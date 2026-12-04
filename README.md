<p align="center">
  <img src="assets/carmentis.svg" width="160" alt="Carmentis logo" />
</p>

# Carmentis Relay

A lightweight signaling and message-relay server that brokers secure, ephemeral
peer-to-peer sessions between two parties: an **initiator** and a **joiner**.

The relay is built with [NestJS](https://nestjs.com/) and uses
[Socket.IO](https://socket.io/) for real-time, bidirectional communication. It
acts purely as a message conduit — it pairs two clients into a session and
forwards messages between them without inspecting or persisting their content.

## How it works

A session connects exactly two peers and follows this lifecycle:

1. A client calls `POST /session/create` to get a unique `sessionId`. It may
   pass a custom reconnection timeout (`timeoutSeconds`).
2. The **initiator** opens a WebSocket connection and emits `init` with the
   `sessionId`. The relay answers `initialized` with a secret `resumeToken`.
3. The **joiner** opens a WebSocket connection and emits `join` with the same
   `sessionId`. The relay answers `joined` with its own `resumeToken` and emits
   `session-ready` to both peers.
4. Either peer emits `message` events. The relay numbers each message with a
   per-recipient sequence number (`seq`) and keeps it **until the recipient
   acknowledges it** with `ack`. Messages sent while the recipient is absent
   (including before the joiner arrives) are queued and delivered in order as
   soon as it is back.
5. If a peer disconnects, the session is **kept**: the other peer receives
   `peer-disconnected`, and the absent peer has a grace period (5 minutes by
   default) to come back with `resume`. It then receives every unacknowledged
   message, in order, and the other peer receives `peer-reconnected`. If the
   grace period runs out, the session is closed and the remaining peer
   receives `session-closed` with `reason: "timeout"`.
6. A peer ends the session explicitly by emitting `close`. Both peers receive
   `session-closed`, both connections are closed, and the session is deleted.
   If the other peer is absent at that moment (disconnected, or joiner not yet
   arrived), the session is kept in a **closed** state instead. No new message
   is accepted. When that peer comes back (`resume`, or `join` for a joiner
   that never joined), it receives its pending messages in order, then
   `session-closed` with `reason: "peer-closed"`, and the session is deleted
   for good. The closed session is kept until the peer's grace period ends (a
   full timeout if the joiner never arrived), then silently deleted.

A session created but never initialized also expires after its timeout.

### Delivery guarantees

Delivery is **at-least-once and ordered** per direction. A message can be
delivered twice, for example when the connection drops before the `ack`
reaches the relay. Clients must therefore:

- keep the highest `seq` they have processed, and ignore any message whose
  `seq` is lower or equal;
- acknowledge processed messages with `ack { seq }` (cumulative). The relay
  drops everything up to `seq` from its queue;
- pass that highest `seq` as `lastSeq` when emitting `resume`.

Sequence numbers are counted separately in each direction and start at 1.

```
  Initiator                Relay                  Joiner
     │  POST /session/create │                       │
     │──────────────────────▶│                       │
     │ { sessionId, timeout }│                       │
     │◀──────────────────────│                       │
     │  emit "init"          │                       │
     │──────────────────────▶│                       │
     │  "initialized" (token)│                       │
     │◀──────────────────────│       emit "join"     │
     │                       │◀──────────────────────│
     │                       │  "joined" (token)     │
     │  "session-ready"      │──────────────────────▶│
     │◀──────────────────────│      "session-ready"  │
     │                       │──────────────────────▶│
     │  emit "message" ─ack─▶│  "message" {seq:1}    │
     │──────────────────────▶│──────────────────────▶│
     │                       │  emit "ack" {seq:1}   │
     │                       │◀──────────────────────│
     │                       │        ✕ disconnect   │
     │  "peer-disconnected"  │                       │
     │◀──────────────────────│                       │
     │  emit "message"       │  (queued, seq:2)      │
     │──────────────────────▶│                       │
     │                       │  emit "resume"        │
     │                       │◀──────────────────────│
     │  "peer-reconnected"   │  "resumed",           │
     │◀──────────────────────│  "message" {seq:2}    │
     │                       │──────────────────────▶│
     │  emit "close"         │                       │
     │──────────────────────▶│  "session-closed"     │
     │  "session-closed"     │──────────────────────▶│
     │◀──────────────────────│                       │
```

## API reference

### REST

| Method | Path              | Body (optional)               | Description                                                                                                                                                              |
| ------ | ----------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET`  | `/`               | —                             | Health check. Returns `Hello World!`.                                                                                                                                    |
| `POST` | `/session/create` | `{ timeoutSeconds?: number }` | Creates a session. Returns `{ sessionId, timeoutSeconds }`. `timeoutSeconds` must be a positive integer; it is capped at `SESSION_MAX_TIMEOUT_SECONDS` (400 if invalid). |

### WebSocket (Socket.IO)

The Socket.IO server is exposed on the same port as the HTTP server. Events
marked "ack" answer through the Socket.IO acknowledgement callback (for example
`socket.emitWithAck(...)`) with `{ ok: true, ... }` or
`{ ok: false, error, message }`.

**Events emitted by the client:**

| Event     | Payload                                                       | Ack           | Description                                                                                         |
| --------- | ------------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------- |
| `init`    | `{ sessionId: string }`                                       | —             | Register as the session initiator.                                                                  |
| `join`    | `{ sessionId: string }`                                       | —             | Register as the session joiner.                                                                     |
| `resume`  | `{ sessionId: string, resumeToken: string, lastSeq: number }` | —             | Reconnect as a participant after a disconnection. Messages up to `lastSeq` are considered received. |
| `message` | any                                                           | `{ ok, seq }` | Send a payload to the other peer. `ok: true` means the relay queued it.                             |
| `ack`     | `{ seq: number }`                                             | `{ ok }`      | Acknowledge every received message up to `seq`.                                                     |
| `close`   | `{ reason?: string }` (≤ 256 chars)                           | `{ ok }`      | Close the session for both peers. If the other peer is absent, it is told when it comes back.       |

**Events emitted by the server:**

| Event               | Payload                                                               | Description                                                                                                                                                                                                                                                     |
| ------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialized`       | `{ sessionId, resumeToken }`                                          | The initiator was registered. Keep `resumeToken` secret: it is required to resume.                                                                                                                                                                              |
| `joined`            | `{ sessionId, resumeToken }`                                          | The joiner was registered.                                                                                                                                                                                                                                      |
| `session-ready`     | —                                                                     | Both peers have registered.                                                                                                                                                                                                                                     |
| `resumed`           | `{ sessionId, role, peerJoined, peerConnected }`                      | The participant was re-attached. Unacknowledged messages follow.                                                                                                                                                                                                |
| `message`           | `{ seq: number, payload: any }`                                       | A payload from the other peer. Acknowledge it with `ack`.                                                                                                                                                                                                       |
| `peer-disconnected` | —                                                                     | The other peer lost its connection. The session stays open during its grace period.                                                                                                                                                                             |
| `peer-reconnected`  | —                                                                     | The other peer came back.                                                                                                                                                                                                                                       |
| `session-closed`    | `{ reason: "closed" \| "peer-closed" \| "timeout", detail?: string }` | The session is over and the connection will be closed. `detail` is the reason passed to `close`. May come right after `resume`/`join` (preceded by pending messages) if the session was closed while you were away; in that case no `resumed`/`joined` is sent. |
| `error`             | `{ code: string, message: string }`                                   | A request was rejected (see codes below).                                                                                                                                                                                                                       |

**Error codes:**

| Code                  | Connection closed           | Meaning                                                               |
| --------------------- | --------------------------- | --------------------------------------------------------------------- |
| `session-not-found`   | yes                         | The `sessionId` is unknown, closed or expired.                        |
| `already-initialized` | yes                         | An initiator already claimed the session.                             |
| `not-initialized`     | yes                         | A joiner connected before the initiator.                              |
| `already-joined`      | yes                         | The session already has a joiner.                                     |
| `already-registered`  | yes                         | This connection is already attached to a session.                     |
| `invalid-token`       | yes                         | `resume` was called with a wrong `resumeToken`.                       |
| `invalid-payload`     | `init`/`join`/`resume` only | The event payload is malformed.                                       |
| `not-registered`      | no                          | `message`/`ack`/`close` was sent before `init`/`join`/`resume`.       |
| `queue-full`          | no                          | The recipient has too many unacknowledged messages; retry after acks. |
| `replaced`            | yes                         | A newer connection resumed this participant (stale connection).       |

## Requirements

- [Node.js](https://nodejs.org/) 20 or later
- [pnpm](https://pnpm.io/) (the project ships a `pnpm-lock.yaml`)

Install pnpm if you don't have it:

```bash
npm install -g pnpm
```

## Local deployment

### 1. Install dependencies

```bash
pnpm install
```

### 2. Run the server

```bash
# Development (rebuilds on change)
pnpm run start:dev

# Plain start
pnpm run start

# Production (runs the compiled output in dist/)
pnpm run build
pnpm run start:prod
```

The server listens on port **3000** by default. Override it with the `PORT`
environment variable:

```bash
PORT=8080 pnpm run start
```

### 3. Verify it's running

```bash
curl http://localhost:3000/
# -> Hello World!

curl -X POST http://localhost:3000/session/create
# -> {"sessionId":"<32-hex-character id>"}
```

## Docker deployment

### Option A — pull the pre-built image

A multi-stage image is published to the GitHub Container Registry by CI on every
push to the default branch and on version tags.

```bash
docker pull ghcr.io/carmentis/relay:latest

docker run -p 3000:3000 ghcr.io/carmentis/relay:latest
```

Available tags include `latest`, the branch name, version tags (e.g. `1.2.3`,
`1.2`, `1`), and commit-SHA tags. See the
[GitHub Actions workflow](.github/workflows) for the full tagging strategy.

### Option B — build the image locally

```bash
docker build -t carmentis-relay .

docker run -p 3000:3000 carmentis-relay
```

The `Dockerfile` uses a two-stage build: the first stage compiles the
TypeScript sources, and the second stage installs production dependencies only
and runs `node dist/main.js`. `NODE_ENV` is set to `production` in the final
image.

### Configuration

| Variable                       | Default   | Description                                                                                |
| ------------------------------ | --------- | ------------------------------------------------------------------------------------------ |
| `PORT`                         | `3000`    | Port the server listens on.                                                                |
| `NODE_ENV`                     | —         | Set to `production` in the image.                                                          |
| `SESSION_TIMEOUT_SECONDS`      | `300`     | Default grace period for a disconnected participant (and for a never-initialized session). |
| `SESSION_MAX_TIMEOUT_SECONDS`  | `3600`    | Upper bound for the `timeoutSeconds` requested at session creation.                        |
| `SESSION_MAX_PENDING_MESSAGES` | `1000`    | Max unacknowledged messages queued per recipient.                                          |
| `SESSION_MAX_PENDING_BYTES`    | `5242880` | Max total size (bytes) of unacknowledged messages queued per recipient.                    |

Invalid values make the server fail at startup.

To change the port at runtime:

```bash
docker run -e PORT=8080 -p 8080:8080 carmentis-relay
```

## Development

```bash
# Run the linter (auto-fixes where possible)
pnpm run lint

# Format the codebase with Prettier
pnpm run format
```

## Testing

```bash
# Unit tests
pnpm run test

# Watch mode
pnpm run test:watch

# Coverage report
pnpm run test:cov

# End-to-end tests
pnpm run test:e2e
```

`test/session.e2e-spec.ts` starts the compiled server (`dist/main.js`) in a
child process and drives it with `socket.io-client`, so run `pnpm run build`
first.

## Project structure

```
src/
├── main.ts                     # Application bootstrap (CORS + listen)
├── app.module.ts               # Root module
├── app.controller.ts           # Health-check endpoint
├── app.service.ts
└── session/
    ├── session.module.ts
    ├── session.controller.ts   # POST /session/create
    ├── session.config.ts       # Environment configuration
    ├── session.service.ts      # In-memory sessions, message queues and timers
    └── session.gateway.ts      # Socket.IO gateway (init/join/resume/message/ack/close)
```

## Notes & limitations

- **In-memory state.** Sessions and queued messages live only in the process
  memory of a single instance: a restart loses them, and peers then get
  `session-not-found` on `resume`. The relay is therefore not horizontally scalable as-is; running
  multiple replicas requires a shared session store or sticky routing so that
  both peers of a session land on the same instance.
- **CORS is fully open.** Both the HTTP layer (`src/main.ts`) and the Socket.IO
  gateway accept any origin (`*`). Restrict this before exposing the relay
  publicly.
- **Opaque relaying.** The server forwards `message` payloads verbatim and does
  not read their content. It holds them in memory only until the recipient
  acknowledges them. End-to-end confidentiality is the responsibility of the
  peers.
- **Disconnection detection.** The relay notices a lost connection only after
  the Socket.IO heartbeat times out (about 45 s with the defaults), unless the
  client closes it cleanly. The ack mechanism makes sure that no message is
  lost in the meantime.
- **Last delivery after a closure is not acknowledged.** When a peer returns
  to a session closed in its absence, its pending messages and the
  `session-closed` notice are sent once and the session is deleted
  immediately. If the connection drops during that delivery, they are lost.

## License

UNLICENSED — see `package.json`.
