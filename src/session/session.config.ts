export interface SessionConfig {
  /** Default grace period (ms) a disconnected participant has to come back. */
  defaultTimeoutMs: number;
  /** Upper bound (ms) for a timeout requested by a client at session creation. */
  maxTimeoutMs: number;
  /** Max number of undelivered/unacknowledged messages queued per recipient. */
  maxPendingMessages: number;
  /** Max total size (bytes) of messages queued per recipient. */
  maxPendingBytes: number;
}

export const SESSION_CONFIG = Symbol('SESSION_CONFIG');

function readPositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(
      `Invalid environment variable ${name}="${raw}": expected a positive integer`,
    );
  }
  return value;
}

export function loadSessionConfig(
  env: NodeJS.ProcessEnv = process.env,
): SessionConfig {
  const defaultTimeoutSeconds = readPositiveInt(
    env,
    'SESSION_TIMEOUT_SECONDS',
    300,
  );
  const maxTimeoutSeconds = readPositiveInt(
    env,
    'SESSION_MAX_TIMEOUT_SECONDS',
    3600,
  );
  if (defaultTimeoutSeconds > maxTimeoutSeconds) {
    throw new Error(
      'SESSION_TIMEOUT_SECONDS must not exceed SESSION_MAX_TIMEOUT_SECONDS',
    );
  }
  return {
    defaultTimeoutMs: defaultTimeoutSeconds * 1000,
    maxTimeoutMs: maxTimeoutSeconds * 1000,
    maxPendingMessages: readPositiveInt(
      env,
      'SESSION_MAX_PENDING_MESSAGES',
      1000,
    ),
    maxPendingBytes: readPositiveInt(
      env,
      'SESSION_MAX_PENDING_BYTES',
      5 * 1024 * 1024,
    ),
  };
}
