import { RedisCallError, RedisTimeoutError } from './redis-call.ts';
import { LockExpiredError } from './storage.ts';
import { ValidationError } from './validation.ts';

export type ErrorCategory =
  | 'lock_expired'
  | 'rate_limited'
  | 'timeout'
  | 'transaction_failed'
  | 'unavailable'
  | 'unknown'
  | 'validation';

// Devvit reports failed platform calls as gRPC errors.
const GRPC_CATEGORIES: Readonly<Record<number, ErrorCategory>> = {
  4: 'timeout',
  8: 'rate_limited',
  14: 'unavailable',
};

function errorCode(error: Error): number | undefined {
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'number' && Number.isSafeInteger(code)) return code;
  // The code may appear only in the message, such as "14 UNAVAILABLE: ...".
  const prefix = /^(\d{1,2}) [A-Z_]+:/.exec(error.message)?.[1];
  return prefix === undefined ? undefined : Number(prefix);
}

// Returns only fixed labels and numeric codes. Error messages can hold private
// data, so they are matched here but never returned.
export function categorizeError(error: unknown): {
  category: ErrorCategory;
  code?: number | undefined;
} {
  if (error instanceof ValidationError) return { category: 'validation' };
  if (error instanceof LockExpiredError) return { category: 'lock_expired' };
  if (error instanceof RedisTimeoutError) return { category: 'timeout' };

  const source = error instanceof RedisCallError ? error.cause : error;
  if (!(source instanceof Error)) return { category: 'unknown' };

  const code = errorCode(source);
  const { message } = source;
  if (/transaction failed|changed concurrently/i.test(message)) {
    return { category: 'transaction_failed', code };
  }
  const known = code === undefined ? undefined : GRPC_CATEGORIES[code];
  if (known) return { category: known, code };
  if (/deadline exceeded|timed out|timeout/i.test(message)) {
    return { category: 'timeout', code };
  }
  if (
    /unavailable|ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|fetch failed/i.test(
      message
    )
  ) {
    return { category: 'unavailable', code };
  }
  return { category: 'unknown', code };
}
