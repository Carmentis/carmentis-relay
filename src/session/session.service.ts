import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { randomBytes, timingSafeEqual } from 'crypto';
import { SESSION_CONFIG } from './session.config';
import type { SessionConfig } from './session.config';

export type Role = 'initiator' | 'joiner';

export type SessionErrorCode =
  | 'session-not-found'
  | 'already-initialized'
  | 'not-initialized'
  | 'already-joined'
  | 'already-registered'
  | 'invalid-token'
  | 'invalid-payload'
  | 'not-registered'
  | 'queue-full';

export class SessionError extends Error {
  constructor(
    public readonly code: SessionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SessionError';
  }
}

export interface QueuedMessage {
  seq: number;
  payload: unknown;
  size: number;
}

interface Participant {
  role: Role;
  /** True once the participant has sent `init` (initiator) or `join` (joiner). */
  registered: boolean;
  token?: string;
  /** Current socket; undefined while the participant is disconnected. */
  socketId?: string;
  /** Messages addressed TO this participant, not yet acknowledged, ordered by seq. */
  outbox: QueuedMessage[];
  outboxBytes: number;
  /** Sequence number assigned to the next message addressed to this participant. */
  nextSeq: number;
  graceTimer?: NodeJS.Timeout;
}

interface Session {
  id: string;
  timeoutMs: number;
  createdAt: Date;
  initiator: Participant;
  joiner: Participant;
  /**
   * Expires a session that was created but never initialized, or a closed
   * session whose joiner never arrived.
   */
  pendingTimer?: NodeJS.Timeout;
  /**
   * Set when a participant closed the session while the other one was absent:
   * the session is kept until that participant comes back (or its grace period
   * runs out) so that it can be told about the closure.
   */
  closed?: { by: Role; detail?: string };
}

export interface SocketBinding {
  sessionId: string;
  role: Role;
}

export interface ResumeResult {
  role: Role;
  /** Socket previously bound to the participant (half-open connection being replaced). */
  previousSocketId?: string;
  peerJoined: boolean;
  peerConnected: boolean;
}

/**
 * Returned by `register`/`resume` when the session was closed while the
 * participant was absent.
 */
export interface ClosedOutcome {
  closed: true;
  /** `closed` for the participant who closed it, `peer-closed` for the other. */
  reason: 'closed' | 'peer-closed';
  detail?: string;
  /** Messages still addressed to the participant, to deliver before the closure. */
  pending: QueuedMessage[];
  /** True when the session has now been deleted for good. */
  final: boolean;
}

export interface CloseResult {
  sessionId: string;
  /** Socket of the other participant if it is connected (it must be notified). */
  peerSocketId?: string;
  /** True when the session is kept, closed, until the absent participant returns. */
  retained: boolean;
}

export function isClosedOutcome(value: unknown): value is ClosedOutcome {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { closed?: unknown }).closed === true
  );
}

export interface EnqueueResult {
  seq: number;
  /** Socket of the recipient if it is currently connected. */
  recipientSocketId?: string;
}

/** Called when a session expires, with the sockets that were still connected to it. */
export type ExpireListener = (
  sessionId: string,
  connectedSocketIds: string[],
) => void;

const otherRole = (role: Role): Role =>
  role === 'initiator' ? 'joiner' : 'initiator';

/**
 * Estimates the size of a payload in bytes. Binary values (Buffer, typed arrays,
 * ArrayBuffer) are counted by their byte length rather than their JSON form.
 */
export function estimatePayloadSize(payload: unknown): number {
  let binaryBytes = 0;
  const json = JSON.stringify(
    payload,
    function (this: Record<string, unknown>, key: string, value: unknown) {
      const raw = this[key];
      if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
        binaryBytes += raw.byteLength;
        return null;
      }
      return value;
    },
  ) as string | undefined;
  return binaryBytes + (json === undefined ? 0 : Buffer.byteLength(json));
}

function tokensEqual(expected: string, provided: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

@Injectable()
export class SessionService implements OnModuleDestroy {
  private readonly logger = new Logger(SessionService.name);
  private readonly sessions = new Map<string, Session>();
  private readonly sockets = new Map<string, SocketBinding>();
  private expireListener?: ExpireListener;

  constructor(@Inject(SESSION_CONFIG) private readonly config: SessionConfig) {}

  onExpire(listener: ExpireListener): void {
    this.expireListener = listener;
  }

  /**
   * Converts the timeout requested at creation (in seconds) into milliseconds,
   * applying the default when absent and clamping to the configured maximum.
   */
  resolveTimeoutMs(requestedSeconds: unknown): number {
    if (requestedSeconds === undefined || requestedSeconds === null) {
      return this.config.defaultTimeoutMs;
    }
    if (
      typeof requestedSeconds !== 'number' ||
      !Number.isInteger(requestedSeconds) ||
      requestedSeconds <= 0
    ) {
      throw new SessionError(
        'invalid-payload',
        'timeoutSeconds must be a positive integer',
      );
    }
    return Math.min(requestedSeconds * 1000, this.config.maxTimeoutMs);
  }

  createSession(timeoutMs: number = this.config.defaultTimeoutMs): string {
    const sessionId = randomBytes(16).toString('hex');
    const session: Session = {
      id: sessionId,
      timeoutMs,
      createdAt: new Date(),
      initiator: this.newParticipant('initiator'),
      joiner: this.newParticipant('joiner'),
    };
    session.pendingTimer = this.startTimer(
      () => this.expire(sessionId),
      timeoutMs,
    );
    this.sessions.set(sessionId, session);
    return sessionId;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  getBinding(socketId: string): SocketBinding | undefined {
    return this.sockets.get(socketId);
  }

  /**
   * Registers a socket as the initiator (`init`) or joiner (`join`) and returns
   * its resume token. If the initiator closed the session before the joiner
   * arrived, the joiner gets a `ClosedOutcome` and the session is deleted.
   */
  register(
    sessionId: string,
    role: Role,
    socketId: string,
  ): string | ClosedOutcome {
    const session = this.requireSession(sessionId);
    this.assertSocketFree(socketId);

    const participant = session[role];
    if (role === 'initiator' && participant.registered) {
      throw new SessionError(
        'already-initialized',
        'Session already initialized',
      );
    }
    if (role === 'joiner') {
      if (!session.initiator.registered) {
        throw new SessionError(
          'not-initialized',
          'Session not yet initialized',
        );
      }
      if (participant.registered) {
        throw new SessionError(
          'already-joined',
          'Session already has a joiner',
        );
      }
      if (session.closed) {
        return this.finalizeClosed(session, participant);
      }
    }

    const token = randomBytes(32).toString('hex');
    participant.registered = true;
    participant.token = token;
    this.bind(session, participant, socketId);

    if (role === 'initiator' && session.pendingTimer) {
      clearTimeout(session.pendingTimer);
      session.pendingTimer = undefined;
    }
    return token;
  }

  /**
   * Re-attaches a participant to a new socket. Messages with `seq <= lastSeq`
   * are considered received and dropped from the participant's outbox.
   */
  resume(
    sessionId: string,
    token: string,
    socketId: string,
    lastSeq: number,
  ): ResumeResult | ClosedOutcome {
    const session = this.requireSession(sessionId);
    const participant = [session.initiator, session.joiner].find(
      (p) =>
        p.registered && p.token !== undefined && tokensEqual(p.token, token),
    );
    if (!participant) {
      throw new SessionError('invalid-token', 'Invalid resume token');
    }
    if (participant.socketId === socketId) {
      throw new SessionError(
        'already-registered',
        'Socket already bound to this session',
      );
    }
    this.assertSocketFree(socketId);

    if (session.closed) {
      if (session.closed.by === participant.role) {
        // The participant who closed the session: remind it, but keep the
        // session so that the other participant can still be told.
        return {
          closed: true,
          reason: 'closed',
          detail: session.closed.detail,
          pending: [],
          final: false,
        };
      }
      this.purge(participant, lastSeq);
      return this.finalizeClosed(session, participant);
    }

    const previousSocketId = participant.socketId;
    if (previousSocketId) {
      this.sockets.delete(previousSocketId);
    }
    this.bind(session, participant, socketId);
    this.purge(participant, lastSeq);

    const peer = session[otherRole(participant.role)];
    return {
      role: participant.role,
      previousSocketId,
      peerJoined: peer.registered,
      peerConnected: peer.socketId !== undefined,
    };
  }

  /**
   * Marks the socket's participant as disconnected and starts its grace period.
   * Returns the binding, or undefined if the socket was not (or no longer) bound.
   */
  markDisconnected(socketId: string): SocketBinding | undefined {
    const binding = this.sockets.get(socketId);
    if (!binding) return undefined;
    this.sockets.delete(socketId);

    const session = this.sessions.get(binding.sessionId);
    const participant = session?.[binding.role];
    if (!session || !participant || participant.socketId !== socketId)
      return undefined;

    participant.socketId = undefined;
    this.clearGrace(participant);
    participant.graceTimer = this.startTimer(
      () => this.expire(session.id),
      session.timeoutMs,
    );
    return binding;
  }

  /** Queues a message from `fromSocketId` for the other participant. */
  enqueue(fromSocketId: string, payload: unknown): EnqueueResult {
    const { session, participant } = this.requireBound(fromSocketId);
    const recipient = session[otherRole(participant.role)];

    let size: number;
    try {
      size = estimatePayloadSize(payload);
    } catch {
      throw new SessionError(
        'invalid-payload',
        'Message payload cannot be serialized',
      );
    }
    if (
      recipient.outbox.length >= this.config.maxPendingMessages ||
      recipient.outboxBytes + size > this.config.maxPendingBytes
    ) {
      throw new SessionError('queue-full', 'Recipient queue is full');
    }

    const seq = recipient.nextSeq++;
    recipient.outbox.push({ seq, payload, size });
    recipient.outboxBytes += size;
    return { seq, recipientSocketId: recipient.socketId };
  }

  /** Cumulative acknowledgement: drops every message up to `seq` from the socket's outbox. */
  ack(socketId: string, seq: number): void {
    const { participant } = this.requireBound(socketId);
    this.purge(participant, seq);
  }

  /** Messages still awaiting acknowledgement by the socket's participant, in order. */
  pendingFor(socketId: string): QueuedMessage[] {
    const { participant } = this.requireBound(socketId);
    return [...participant.outbox];
  }

  peerSocketId(socketId: string): string | undefined {
    const { session, participant } = this.requireBound(socketId);
    return session[otherRole(participant.role)].socketId;
  }

  /** Socket of the participant opposite to `role` in the session, if connected. */
  peerSocketIdOf(sessionId: string, role: Role): string | undefined {
    return this.sessions.get(sessionId)?.[otherRole(role)].socketId;
  }

  /**
   * Explicit closure requested by the socket's participant. If the other
   * participant is connected, the session is deleted right away. Otherwise it
   * is kept in a closed state until that participant comes back (it is then
   * told about the closure) or its grace period runs out.
   */
  closeBy(socketId: string, detail?: string): CloseResult {
    const { session, participant } = this.requireBound(socketId);
    const peer = session[otherRole(participant.role)];

    if (peer.socketId !== undefined) {
      const peerSocketId = peer.socketId;
      this.close(session.id);
      return { sessionId: session.id, peerSocketId, retained: false };
    }

    session.closed = { by: participant.role, detail };
    this.sockets.delete(socketId);
    participant.socketId = undefined;
    this.clearGrace(participant);
    if (!peer.registered) {
      // The joiner never arrived: keep the closure for a full timeout.
      if (session.pendingTimer) clearTimeout(session.pendingTimer);
      session.pendingTimer = this.startTimer(
        () => this.expire(session.id),
        session.timeoutMs,
      );
    }
    // Otherwise the peer's grace timer keeps running and bounds the retention.
    return { sessionId: session.id, retained: true };
  }

  /** Deletes the session and returns the sockets that were still connected to it. */
  close(sessionId: string): string[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];

    if (session.pendingTimer) clearTimeout(session.pendingTimer);
    const connected: string[] = [];
    for (const participant of [session.initiator, session.joiner]) {
      this.clearGrace(participant);
      if (participant.socketId) {
        this.sockets.delete(participant.socketId);
        connected.push(participant.socketId);
      }
    }
    this.sessions.delete(sessionId);
    return connected;
  }

  onModuleDestroy(): void {
    for (const sessionId of [...this.sessions.keys()]) {
      this.close(sessionId);
    }
  }

  private expire(sessionId: string): void {
    if (!this.sessions.has(sessionId)) return;
    this.logger.log(`Session expired [sessionId=${sessionId}]`);
    const connected = this.close(sessionId);
    this.expireListener?.(sessionId, connected);
  }

  /** Builds the closure notice for the returning participant and deletes the session. */
  private finalizeClosed(
    session: Session,
    participant: Participant,
  ): ClosedOutcome {
    const outcome: ClosedOutcome = {
      closed: true,
      reason: 'peer-closed',
      detail: session.closed?.detail,
      pending: [...participant.outbox],
      final: true,
    };
    this.close(session.id);
    return outcome;
  }

  private newParticipant(role: Role): Participant {
    return { role, registered: false, outbox: [], outboxBytes: 0, nextSeq: 1 };
  }

  private bind(
    session: Session,
    participant: Participant,
    socketId: string,
  ): void {
    this.clearGrace(participant);
    participant.socketId = socketId;
    this.sockets.set(socketId, {
      sessionId: session.id,
      role: participant.role,
    });
  }

  private purge(participant: Participant, upToSeq: number): void {
    while (
      participant.outbox.length > 0 &&
      participant.outbox[0].seq <= upToSeq
    ) {
      const removed = participant.outbox.shift()!;
      participant.outboxBytes -= removed.size;
    }
  }

  private clearGrace(participant: Participant): void {
    if (participant.graceTimer) {
      clearTimeout(participant.graceTimer);
      participant.graceTimer = undefined;
    }
  }

  private startTimer(callback: () => void, ms: number): NodeJS.Timeout {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  }

  private requireSession(sessionId: string): Session {
    const session = this.sessions.get(sessionId);
    if (!session)
      throw new SessionError('session-not-found', 'Session not found');
    return session;
  }

  private assertSocketFree(socketId: string): void {
    if (this.sockets.has(socketId)) {
      throw new SessionError(
        'already-registered',
        'Socket already bound to a session',
      );
    }
  }

  private requireBound(socketId: string): {
    session: Session;
    participant: Participant;
  } {
    const binding = this.sockets.get(socketId);
    const session = binding && this.sessions.get(binding.sessionId);
    if (!binding || !session) {
      throw new SessionError(
        'not-registered',
        'Socket is not registered in a session',
      );
    }
    return { session, participant: session[binding.role] };
  }
}
