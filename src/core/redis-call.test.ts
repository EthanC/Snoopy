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

void test('retries a failed Redis call once', async () => {
  let calls = 0;
  const result = await callRedis(async () => {
    calls += 1;
    if (calls === 1) throw new Error('unavailable');
    return 'value';
  });
  assert.equal(result, 'value');
  assert.equal(calls, 2);

  calls = 0;
  await assert.rejects(
    callRedis(async () => {
      calls += 1;
      throw new Error(`failure ${calls}`);
    }),
    /failure 2/
  );
  assert.equal(calls, 2);
});
