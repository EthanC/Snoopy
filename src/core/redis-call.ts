export const REDIS_TIMEOUT_MS = 3_000;

export class RedisTimeoutError extends Error {
  constructor() {
    super('Snoopy storage did not respond in time. Try again.');
    this.name = 'RedisTimeoutError';
  }
}

// Devvit ends requests after 30 seconds without running `finally` blocks, so a
// hung Redis call must fail early enough to release locks and write logs.
export async function callRedis<T>(operation: () => Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new RedisTimeoutError()),
          REDIS_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
