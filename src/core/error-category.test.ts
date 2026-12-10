import assert from 'node:assert/strict';
import test from 'node:test';
import { categorizeError } from './error-category.ts';
import { RedisCallError, RedisTimeoutError } from './redis-call.ts';
import { LockExpiredError } from './storage.ts';
import { ValidationError } from './validation.ts';

void test('labels errors with a fixed category and numeric code', () => {
  const redisError = (cause: unknown) =>
    new RedisCallError('get_state', undefined, { cause });
  const cases: [unknown, string, number | undefined][] = [
    [new RedisTimeoutError('get_state'), 'timeout', undefined],
    [new LockExpiredError(), 'lock_expired', undefined],
    [new ValidationError('Select a user.'), 'validation', undefined],
    [
      redisError(new Error('2 UNKNOWN: redis: transaction failed')),
      'transaction_failed',
      2,
    ],
    [redisError(new Error('14 UNAVAILABLE: secret')), 'unavailable', 14],
    [redisError(Object.assign(new Error('secret'), { code: 4 })), 'timeout', 4],
    [redisError(new Error('context deadline exceeded')), 'timeout', undefined],
    [new Error('read ECONNRESET'), 'unavailable', undefined],
    [new Error('13 INTERNAL: secret'), 'unknown', 13],
    [redisError('secret'), 'unknown', undefined],
  ];

  for (const [error, category, code] of cases) {
    const result = categorizeError(error);
    assert.equal(result.category, category);
    assert.equal(result.code, code);
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  }
});
