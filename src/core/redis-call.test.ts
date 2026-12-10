import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REDIS_TIMEOUT_MS,
  RedisTimeoutError,
  callRedis,
} from './redis-call.ts';

void test('returns the result of a Redis call', async () => {
  assert.equal(await callRedis(async () => 'value'), 'value');
});

void test('fails a Redis call that never settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const result = assert.rejects(
    callRedis(() => new Promise<never>(() => undefined)),
    RedisTimeoutError
  );
  t.mock.timers.tick(REDIS_TIMEOUT_MS);
  await result;
});
