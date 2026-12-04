/**
 * End-to-end tests of the session relay protocol (v2).
 *
 * The compiled server (`dist/main.js`) is started in a child process and driven
 * with real Socket.IO clients. Run `pnpm run build` before these tests.
 */
import { ChildProcess, spawn } from 'child_process';
import { existsSync } from 'fs';
import { createServer } from 'net';
import { join } from 'path';
import { io, Socket } from 'socket.io-client';

jest.setTimeout(15000);

const MAIN = join(__dirname, '..', 'dist', 'main.js');

interface RelayServer {
  url: string;
  stop: () => Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function startServer(
  env: Record<string, string> = {},
): Promise<RelayServer> {
  if (!existsSync(MAIN)) {
    throw new Error(`${MAIN} not found: run "pnpm run build" first`);
  }
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, [MAIN], {
    env: { ...process.env, ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve, reject) => {
    let output = '';
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('successfully started')) resolve();
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.on('exit', (code) =>
      reject(new Error(`Server exited (${code}):\n${output}`)),
    );
  });
  return {
    url: `http://localhost:${port}`,
    stop: () =>
      new Promise<void>((resolve) => {
        child.removeAllListeners('exit');
        child.on('exit', () => resolve());
        child.kill();
      }),
  };
}

const sockets: Socket[] = [];

function connect(url: string): Socket {
  const socket = io(url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
  });
  sockets.push(socket);
  return socket;
}

/** Shape shared by every event and ack the relay sends (fields depend on the event). */
interface ServerEvent {
  sessionId?: string;
  resumeToken?: string;
  role?: string;
  peerJoined?: boolean;
  peerConnected?: boolean;
  seq?: number;
  payload?: unknown;
  ok?: boolean;
  error?: string;
  code?: string;
  message?: string;
  reason?: string;
  detail?: string;
}

interface RelayedMessage {
  seq: number;
  payload: unknown;
}

function send(
  socket: Socket,
  event: string,
  data?: unknown,
): Promise<ServerEvent> {
  return socket.emitWithAck(event, data) as Promise<ServerEvent>;
}

function next<T = ServerEvent>(
  socket: Socket,
  event: string,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for "${event}"`)),
      timeoutMs,
    );
    socket.once(event, (data: T) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

/** Resolves if `event` is NOT received within `ms`. */
function silence(socket: Socket, event: string, ms = 300): Promise<void> {
  return new Promise((resolve, reject) => {
    const handler = () => reject(new Error(`Unexpected "${event}"`));
    socket.once(event, handler);
    setTimeout(() => {
      socket.off(event, handler);
      resolve();
    }, ms);
  });
}

function recorder(socket: Socket): RelayedMessage[] {
  const received: RelayedMessage[] = [];
  socket.on('message', (m: RelayedMessage) => received.push(m));
  return received;
}

async function until(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs)
      throw new Error('Condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function createSession(
  url: string,
  body?: object,
): Promise<{ sessionId: string; timeoutSeconds: number }> {
  const res = await fetch(`${url}/session/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status !== 201)
    throw new Error(`create failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as { sessionId: string; timeoutSeconds: number };
}

/** Creates a session with an initiator and a joiner both connected. */
async function pair(url: string, body?: object) {
  const { sessionId } = await createSession(url, body);
  const initiator = connect(url);
  const initialized = next(initiator, 'initialized');
  initiator.emit('init', { sessionId });
  const { resumeToken: initiatorToken } = await initialized;

  const joiner = connect(url);
  const joined = next(joiner, 'joined');
  const readyI = next(initiator, 'session-ready');
  const readyJ = next(joiner, 'session-ready');
  joiner.emit('join', { sessionId });
  const { resumeToken: joinerToken } = await joined;
  await Promise.all([readyI, readyJ]);
  return { sessionId, initiator, joiner, initiatorToken, joinerToken };
}

afterEach(() => {
  while (sockets.length) sockets.pop()!.disconnect();
});

describe('Session relay (e2e)', () => {
  let server: RelayServer;

  beforeAll(async () => {
    server = await startServer();
  });
  afterAll(async () => {
    await server.stop();
  });

  it('creates a session with the default or a requested timeout', async () => {
    expect((await createSession(server.url)).timeoutSeconds).toBe(300);
    expect(
      (await createSession(server.url, { timeoutSeconds: 30 })).timeoutSeconds,
    ).toBe(30);
    expect(
      (await createSession(server.url, { timeoutSeconds: 999999 }))
        .timeoutSeconds,
    ).toBe(3600);
    const res = await fetch(`${server.url}/session/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timeoutSeconds: -1 }),
    });
    expect(res.status).toBe(400);
  });

  it('relays messages between connected peers with sender acks', async () => {
    const { initiator, joiner } = await pair(server.url);
    const incoming = next(joiner, 'message');
    const ack = await send(initiator, 'message', { hello: 'world' });
    expect(ack).toEqual({ ok: true, seq: 1 });
    expect(await incoming).toEqual({ seq: 1, payload: { hello: 'world' } });
  });

  it('delivers messages sent before the joiner arrives, in order', async () => {
    const { sessionId } = await createSession(server.url);
    const initiator = connect(server.url);
    const initialized = next(initiator, 'initialized');
    initiator.emit('init', { sessionId });
    await initialized;

    for (const n of [1, 2, 3]) await send(initiator, 'message', n);

    const joiner = connect(server.url);
    const received = recorder(joiner);
    joiner.emit('join', { sessionId });
    await until(() => received.length === 3);
    expect(received).toEqual([
      { seq: 1, payload: 1 },
      { seq: 2, payload: 2 },
      { seq: 3, payload: 3 },
    ]);
  });

  it('keeps the session on disconnect, notifies the peer, and replays unacked messages in order on resume', async () => {
    const { sessionId, initiator, joiner, joinerToken } = await pair(
      server.url,
    );

    // seq 1 is received and acknowledged before the disconnection.
    const first = next(joiner, 'message');
    await send(initiator, 'message', 'm1');
    await first;
    await send(joiner, 'ack', { seq: 1 });

    const peerDown = next(initiator, 'peer-disconnected');
    joiner.disconnect();
    await peerDown;

    for (const m of ['m2', 'm3', 'm4']) {
      expect((await send(initiator, 'message', m)).ok).toBe(true);
    }

    const joiner2 = connect(server.url);
    const received = recorder(joiner2);
    const resumed = next(joiner2, 'resumed');
    const peerUp = next(initiator, 'peer-reconnected');
    joiner2.emit('resume', { sessionId, resumeToken: joinerToken, lastSeq: 2 });
    expect(await resumed).toEqual({
      sessionId,
      role: 'joiner',
      peerJoined: true,
      peerConnected: true,
    });
    await peerUp;

    // seq 1 was acked, seq 2 is covered by lastSeq: only 3 and 4 are replayed.
    await until(() => received.length === 2);
    expect(received).toEqual([
      { seq: 3, payload: 'm3' },
      { seq: 4, payload: 'm4' },
    ]);

    // New messages keep flowing after the replay, in both directions.
    const back = next(initiator, 'message');
    await send(joiner2, 'message', 'reply');
    expect(await back).toEqual({ seq: 1, payload: 'reply' });
  });

  it('rejects a resume with an invalid token', async () => {
    const { sessionId } = await pair(server.url);
    const intruder = connect(server.url);
    const error = next(intruder, 'error');
    intruder.emit('resume', { sessionId, resumeToken: 'nope', lastSeq: 0 });
    expect((await error).code).toBe('invalid-token');
  });

  it('replaces a stale connection without notifying the peer of a disconnection', async () => {
    const { sessionId, initiator, joiner, joinerToken } = await pair(
      server.url,
    );
    const replaced = next(joiner, 'error');
    const joiner2 = connect(server.url);
    const resumed = next(joiner2, 'resumed');
    const noPeerEvent = silence(initiator, 'peer-disconnected');
    joiner2.emit('resume', { sessionId, resumeToken: joinerToken, lastSeq: 0 });
    expect((await replaced).code).toBe('replaced');
    await resumed;
    await noPeerEvent;

    const incoming = next(joiner2, 'message');
    await send(initiator, 'message', 'still here');
    expect((await incoming).payload).toBe('still here');
  });

  it('closes the session explicitly and notifies the peer', async () => {
    const { sessionId, initiator, joiner, initiatorToken } = await pair(
      server.url,
    );
    const peerClosed = next(joiner, 'session-closed');
    const selfClosed = next(initiator, 'session-closed');
    expect(await send(initiator, 'close', { reason: 'done' })).toEqual({
      ok: true,
    });
    expect(await peerClosed).toEqual({ reason: 'peer-closed', detail: 'done' });
    expect(await selfClosed).toEqual({ reason: 'closed' });

    const late = connect(server.url);
    const error = next(late, 'error');
    late.emit('resume', { sessionId, resumeToken: initiatorToken, lastSeq: 0 });
    expect((await error).code).toBe('session-not-found');
  });

  describe('explicit closure while the peer is absent', () => {
    /** Connects a new socket, emits `event`, and collects messages until `session-closed`. */
    async function returnToClosed(event: 'resume' | 'join', data: object) {
      const socket = connect(server.url);
      const received = recorder(socket);
      let joined = false;
      socket.on('joined', () => (joined = true));
      socket.on('resumed', () => (joined = true));
      const closed = next(socket, 'session-closed');
      socket.emit(event, data);
      return { closed: await closed, received, joined };
    }

    async function closeWhileJoinerAway(body?: object) {
      const session = await pair(server.url, body);
      const peerDown = next(session.initiator, 'peer-disconnected');
      session.joiner.disconnect();
      await peerDown;
      return session;
    }

    it('delivers pending messages then the closure when the peer comes back, then deletes the session', async () => {
      const { sessionId, initiator, joinerToken } =
        await closeWhileJoinerAway();
      await send(initiator, 'message', 'm1');
      await send(initiator, 'message', 'm2');
      const selfClosed = next(initiator, 'session-closed');
      expect(await send(initiator, 'close', { reason: 'done' })).toEqual({
        ok: true,
      });
      expect(await selfClosed).toEqual({ reason: 'closed' });

      const back = await returnToClosed('resume', {
        sessionId,
        resumeToken: joinerToken,
        lastSeq: 0,
      });
      expect(back.received).toEqual([
        { seq: 1, payload: 'm1' },
        { seq: 2, payload: 'm2' },
      ]);
      expect(back.closed).toEqual({ reason: 'peer-closed', detail: 'done' });
      expect(back.joined).toBe(false);

      const again = connect(server.url);
      const error = next(again, 'error');
      again.emit('resume', { sessionId, resumeToken: joinerToken, lastSeq: 0 });
      expect((await error).code).toBe('session-not-found');
    });

    it('tells a joiner arriving after the closure, with the messages sent before it', async () => {
      const { sessionId } = await createSession(server.url);
      const initiator = connect(server.url);
      const initialized = next(initiator, 'initialized');
      initiator.emit('init', { sessionId });
      await initialized;
      await send(initiator, 'message', 'before close');
      expect(await send(initiator, 'close', { reason: 'bye' })).toEqual({
        ok: true,
      });

      const back = await returnToClosed('join', { sessionId });
      expect(back.received).toEqual([{ seq: 1, payload: 'before close' }]);
      expect(back.closed).toEqual({ reason: 'peer-closed', detail: 'bye' });
      expect(back.joined).toBe(false);

      const late = connect(server.url);
      const error = next(late, 'error');
      late.emit('join', { sessionId });
      expect((await error).code).toBe('session-not-found');
    });

    it('keeps the closure for the peer when the closer resumes first', async () => {
      const { sessionId, initiator, initiatorToken, joinerToken } =
        await closeWhileJoinerAway();
      expect(await send(initiator, 'close', { reason: 'x' })).toEqual({
        ok: true,
      });

      const closer = await returnToClosed('resume', {
        sessionId,
        resumeToken: initiatorToken,
        lastSeq: 0,
      });
      expect(closer.closed).toEqual({ reason: 'closed', detail: 'x' });

      const peer = await returnToClosed('resume', {
        sessionId,
        resumeToken: joinerToken,
        lastSeq: 0,
      });
      expect(peer.closed).toEqual({ reason: 'peer-closed', detail: 'x' });
    });

    it('forgets the closure once the absent peer grace period runs out', async () => {
      const { sessionId, initiator, joinerToken } = await closeWhileJoinerAway({
        timeoutSeconds: 1,
      });
      expect(await send(initiator, 'close')).toEqual({ ok: true });
      await new Promise((r) => setTimeout(r, 1300));

      const late = connect(server.url);
      const error = next(late, 'error');
      late.emit('resume', { sessionId, resumeToken: joinerToken, lastSeq: 0 });
      expect((await error).code).toBe('session-not-found');
    });
  });

  it('closes the session when a participant does not come back within the timeout', async () => {
    const { initiator, joiner } = await pair(server.url, { timeoutSeconds: 1 });
    const closed = next(initiator, 'session-closed', 3000);
    joiner.disconnect();
    expect(await closed).toEqual({ reason: 'timeout' });
  });

  it('expires a session that is never initialized', async () => {
    const { sessionId } = await createSession(server.url, {
      timeoutSeconds: 1,
    });
    await new Promise((r) => setTimeout(r, 1300));
    const initiator = connect(server.url);
    const error = next(initiator, 'error');
    initiator.emit('init', { sessionId });
    expect((await error).code).toBe('session-not-found');
  });

  it('rejects malformed payloads without crashing', async () => {
    const client = connect(server.url);
    const error = next(client, 'error');
    client.emit('init');
    expect((await error).code).toBe('invalid-payload');
    expect((await createSession(server.url)).sessionId).toHaveLength(32);
  });
});

describe('Session relay queue limits (e2e)', () => {
  let server: RelayServer;

  beforeAll(async () => {
    server = await startServer({ SESSION_MAX_PENDING_MESSAGES: '2' });
  });
  afterAll(async () => {
    await server.stop();
  });

  it('refuses messages once the recipient queue is full, and accepts again after an ack', async () => {
    const { initiator, joiner } = await pair(server.url);
    const received = recorder(joiner);
    expect((await send(initiator, 'message', 'a')).ok).toBe(true);
    expect((await send(initiator, 'message', 'b')).ok).toBe(true);
    expect(await send(initiator, 'message', 'c')).toMatchObject({
      ok: false,
      error: 'queue-full',
    });

    await until(() => received.length === 2);
    await send(joiner, 'ack', { seq: 2 });
    expect(await send(initiator, 'message', 'c')).toEqual({
      ok: true,
      seq: 3,
    });
  });
});
