import { AsyncLocalStorage } from 'node:async_hooks';

export const REDIS_TIMEOUT_MS = 3_000;
const REDIS_RETRY_DELAY_MS = 100;

export type RedisStep =
  | 'acquire_lock'
  | 'check_seen'
  | 'cleanup_seen'
  | 'get_lock_age'
  | 'get_logging_config'
  | 'get_state'
  | 'get_watch'
  | 'list_due'
  | 'list_watches'
  | 'mark_seen'
  | 'record_failure'
  | 'release_lock'
  | 'save_state'
  | 'schedule_watch'
  | 'unschedule_watch';

export class RedisCallError extends Error {
  readonly step: RedisStep;

  constructor(
    step: RedisStep,
    message = 'Snoopy storage is unavailable. Try again.',
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'RedisCallError';
    this.step = step;
  }
}

export class RedisTimeoutError extends RedisCallError {
  constructor(step: RedisStep) {
    super(step, 'Snoopy storage did not respond in time. Try again.');
    this.name = 'RedisTimeoutError';
  }
}

const deadlines = new AsyncLocalStorage<number | undefined>();

// Makes every `callRedis` started inside `work` end by `deadlineMs`, so a chain of
// slow calls cannot outlast the request. Pass `undefined` to lift an outer deadline.
export function withRedisDeadline<T>(
  deadlineMs: number | undefined,
  work: () => Promise<T>
): Promise<T> {
  return deadlines.run(deadlineMs, work);
}

// Devvit ends requests after 30 seconds without running `finally` blocks, so a
// hung Redis call must fail early enough to release locks and write logs. A call
// that fails quickly is retried once within the same timeout, so `operation` must
// be safe to run again even if the failed attempt reached Redis.
export async function callRedis<T>(
  step: RedisStep,
  operation: () => Promise<T>
): Promise<T> {
  const deadlineMs = deadlines.getStore();
  const timeoutMs =
    deadlineMs === undefined
      ? REDIS_TIMEOUT_MS
      : Math.min(REDIS_TIMEOUT_MS, deadlineMs - Date.now());
  if (timeoutMs <= 0) throw new RedisTimeoutError(step);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const attempt = async (): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      await new Promise((resolve) => setTimeout(resolve, REDIS_RETRY_DELAY_MS));
      if (timedOut) throw error;
      return await operation();
    }
  };

  try {
    return await Promise.race([
      attempt(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          timedOut = true;
          reject(new RedisTimeoutError(step));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    throw error instanceof RedisTimeoutError
      ? error
      : new RedisCallError(step, undefined, { cause: error });
  } finally {
    clearTimeout(timeout);
  }
}
