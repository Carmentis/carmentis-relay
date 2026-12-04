import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import {
  ClosedOutcome,
  isClosedOutcome,
  SessionError,
  SessionErrorCode,
  SessionService,
} from './session.service';

const MAX_CLOSE_REASON_LENGTH = 256;

type AckResponse =
  | { ok: true; seq?: number }
  | { ok: false; error: SessionErrorCode; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

@WebSocketGateway({
  cors: {
    origin: '*',
  },
})
export class SessionGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(SessionGateway.name);

  constructor(private readonly sessionService: SessionService) {}

  afterInit() {
    this.sessionService.onExpire((sessionId, connectedSocketIds) => {
      for (const socketId of connectedSocketIds) {
        const socket = this.socket(socketId);
        if (!socket) continue;
        this.logger.debug(
          `Notifying client of session timeout [socketId=${socketId}, sessionId=${sessionId}]`,
        );
        socket.emit('session-closed', { reason: 'timeout' });
        socket.disconnect();
      }
    });
  }

  handleConnection(client: Socket) {
    this.logger.log(`Client connected [socketId=${client.id}]`);
  }

  handleDisconnect(client: Socket) {
    const binding = this.sessionService.markDisconnected(client.id);
    if (!binding) {
      this.logger.debug(
        `Client disconnected without active session [socketId=${client.id}]`,
      );
      return;
    }
    const { sessionId, role } = binding;
    this.logger.log(
      `Client disconnected, grace period started [socketId=${client.id}, sessionId=${sessionId}, role=${role}]`,
    );

    this.socket(this.sessionService.peerSocketIdOf(sessionId, role))?.emit(
      'peer-disconnected',
    );
  }

  @SubscribeMessage('init')
  handleInit(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ) {
    const sessionId = isRecord(payload) ? payload.sessionId : undefined;
    if (typeof sessionId !== 'string') {
      return this.reject(
        client,
        new SessionError('invalid-payload', 'sessionId is required'),
        true,
      );
    }

    let result: ReturnType<SessionService['register']>;
    try {
      result = this.sessionService.register(sessionId, 'initiator', client.id);
    } catch (error) {
      return this.reject(client, error, true);
    }
    if (isClosedOutcome(result)) return this.finishClosed(client, result);
    const resumeToken = result;

    this.logger.log(
      `Session initialized by client [socketId=${client.id}, sessionId=${sessionId}]`,
    );
    client.emit('initialized', { sessionId, resumeToken });
  }

  @SubscribeMessage('join')
  handleJoin(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ) {
    const sessionId = isRecord(payload) ? payload.sessionId : undefined;
    if (typeof sessionId !== 'string') {
      return this.reject(
        client,
        new SessionError('invalid-payload', 'sessionId is required'),
        true,
      );
    }

    let result: ReturnType<SessionService['register']>;
    try {
      result = this.sessionService.register(sessionId, 'joiner', client.id);
    } catch (error) {
      return this.reject(client, error, true);
    }
    if (isClosedOutcome(result)) {
      // The initiator closed the session before the joiner arrived.
      this.logger.log(
        `Joiner arrived after closure [socketId=${client.id}, sessionId=${sessionId}]`,
      );
      return this.finishClosed(client, result);
    }
    const resumeToken = result;

    this.logger.log(
      `Client joined session [socketId=${client.id}, sessionId=${sessionId}]`,
    );
    client.emit('joined', { sessionId, resumeToken });

    this.logger.log(
      `Session ready: both clients registered [sessionId=${sessionId}]`,
    );
    this.socket(this.sessionService.peerSocketId(client.id))?.emit(
      'session-ready',
    );
    client.emit('session-ready');

    // Deliver messages the initiator sent before the joiner arrived.
    this.flush(client);
  }

  @SubscribeMessage('resume')
  handleResume(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ) {
    const sessionId = isRecord(payload) ? payload.sessionId : undefined;
    const resumeToken = isRecord(payload) ? payload.resumeToken : undefined;
    const lastSeq = isRecord(payload) ? (payload.lastSeq ?? 0) : undefined;
    if (
      typeof sessionId !== 'string' ||
      typeof resumeToken !== 'string' ||
      !isSeq(lastSeq)
    ) {
      return this.reject(
        client,
        new SessionError(
          'invalid-payload',
          'sessionId, resumeToken and a non-negative integer lastSeq are required',
        ),
        true,
      );
    }

    let result: ReturnType<SessionService['resume']>;
    try {
      result = this.sessionService.resume(
        sessionId,
        resumeToken,
        client.id,
        lastSeq,
      );
    } catch (error) {
      return this.reject(client, error, true);
    }
    if (isClosedOutcome(result)) {
      this.logger.log(
        `Client resumed a closed session [socketId=${client.id}, sessionId=${sessionId}, final=${result.final}]`,
      );
      return this.finishClosed(client, result);
    }

    const { role, previousSocketId, peerJoined, peerConnected } = result;
    if (previousSocketId) {
      this.logger.log(
        `Replacing stale connection [old=${previousSocketId}, new=${client.id}, sessionId=${sessionId}]`,
      );
      const stale = this.socket(previousSocketId);
      stale?.emit('error', {
        code: 'replaced',
        message: 'Connection replaced by a newer one',
      });
      stale?.disconnect();
    } else {
      this.socket(this.sessionService.peerSocketId(client.id))?.emit(
        'peer-reconnected',
      );
    }

    this.logger.log(
      `Client resumed session [socketId=${client.id}, sessionId=${sessionId}, role=${role}]`,
    );
    client.emit('resumed', { sessionId, role, peerJoined, peerConnected });
    this.flush(client);
  }

  @SubscribeMessage('message')
  handleMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ): AckResponse {
    let seq: number;
    let recipientSocketId: string | undefined;
    try {
      ({ seq, recipientSocketId } = this.sessionService.enqueue(
        client.id,
        payload,
      ));
    } catch (error) {
      return this.reject(client, error);
    }

    const recipient = this.socket(recipientSocketId);
    if (recipient) {
      this.logger.debug(
        `Message forwarded [from=${client.id}, to=${recipient.id}, seq=${seq}]`,
      );
      recipient.emit('message', { seq, payload });
    } else {
      this.logger.debug(
        `Message queued, peer not connected [from=${client.id}, seq=${seq}]`,
      );
    }
    return { ok: true, seq };
  }

  @SubscribeMessage('ack')
  handleAck(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ): AckResponse {
    const seq = isRecord(payload) ? payload.seq : undefined;
    if (!isSeq(seq)) {
      return this.reject(
        client,
        new SessionError(
          'invalid-payload',
          'seq must be a non-negative integer',
        ),
      );
    }
    try {
      this.sessionService.ack(client.id, seq);
    } catch (error) {
      return this.reject(client, error);
    }
    return { ok: true };
  }

  @SubscribeMessage('close')
  handleClose(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ): AckResponse {
    const reason = isRecord(payload) ? payload.reason : undefined;
    if (
      reason !== undefined &&
      (typeof reason !== 'string' || reason.length > MAX_CLOSE_REASON_LENGTH)
    ) {
      return this.reject(
        client,
        new SessionError(
          'invalid-payload',
          `reason must be a string of at most ${MAX_CLOSE_REASON_LENGTH} characters`,
        ),
      );
    }

    let result: ReturnType<SessionService['closeBy']>;
    try {
      result = this.sessionService.closeBy(client.id, reason);
    } catch (error) {
      return this.reject(client, error);
    }
    this.logger.log(
      `Session closed by client [socketId=${client.id}, sessionId=${result.sessionId}, retainedForPeer=${result.retained}]`,
    );

    const peer = this.socket(result.peerSocketId);
    peer?.emit('session-closed', { reason: 'peer-closed', detail: reason });
    peer?.disconnect();
    client.emit('session-closed', { reason: 'closed' });
    // Let the ack callback be delivered before the connection is closed.
    setImmediate(() => client.disconnect());
    return { ok: true };
  }

  /**
   * Tells a participant returning to a closed session about the closure:
   * pending messages first, in order, then `session-closed`.
   */
  private finishClosed(client: Socket, outcome: ClosedOutcome): void {
    for (const { seq, payload } of outcome.pending) {
      client.emit('message', { seq, payload });
    }
    client.emit('session-closed', {
      reason: outcome.reason,
      detail: outcome.detail,
    });
    client.disconnect();
  }

  private flush(client: Socket): void {
    for (const { seq, payload } of this.sessionService.pendingFor(client.id)) {
      client.emit('message', { seq, payload });
    }
  }

  private socket(socketId: string | undefined): Socket | undefined {
    return socketId ? this.server.sockets.sockets.get(socketId) : undefined;
  }

  private reject(
    client: Socket,
    error: unknown,
    disconnect = false,
  ): AckResponse {
    if (!(error instanceof SessionError)) throw error;
    this.logger.warn(
      `Request rejected [socketId=${client.id}, code=${error.code}]: ${error.message}`,
    );
    client.emit('error', { code: error.code, message: error.message });
    if (disconnect) client.disconnect();
    return { ok: false, error: error.code, message: error.message };
  }
}
