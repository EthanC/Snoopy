export const REDIS_TIMEOUT_MS = 3_000;
const REDIS_RETRY_DELAY_MS = 100;

export class RedisTimeoutError extends Error {
  constructor() {
    super('Snoopy storage did not respond in time. Try again.');
    this.name = 'RedisTimeoutError';
  }
}

// Devvit ends requests after 30 seconds without running `finally` blocks, so a
// hung Redis call must fail early enough to release locks and write logs. A call
// that fails quickly is retried once within the same timeout, so `operation` must
// be safe to run again even if the failed attempt reached Redis.
export async function callRedis<T>(operation: () => Promise<T>): Promise<T> {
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
          reject(new RedisTimeoutError());
        }, REDIS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
