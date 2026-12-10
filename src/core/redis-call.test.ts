import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REDIS_TIMEOUT_MS,
  RedisCallError,
  RedisTimeoutError,
  callRedis,
  withRedisDeadline,
} from './redis-call.ts';

void test('returns the result of a Redis call', async () => {
  assert.equal(await callRedis('get_state', async () => 'value'), 'value');
});

void test('fails a Redis call that never settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const result = assert.rejects(
    callRedis('get_state', () => new Promise<never>(() => undefined)),
    (error) => error instanceof RedisTimeoutError && error.step === 'get_state'
  );
  t.mock.timers.tick(REDIS_TIMEOUT_MS);
  await result;
});

void test('retries a failed Redis call once', async () => {
  let calls = 0;
  const result = await callRedis('get_state', async () => {
    calls += 1;
    if (calls === 1) throw new Error('unavailable');
    return 'value';
  });
  assert.equal(result, 'value');
  assert.equal(calls, 2);

  calls = 0;
  await assert.rejects(
    callRedis('get_state', async () => {
      calls += 1;
      throw new Error(`failure ${calls}`);
    }),
    (error) =>
      error instanceof RedisCallError &&
      error.step === 'get_state' &&
      !error.message.includes('failure') &&
      (error.cause as Error).message === 'failure 2'
  );
  assert.equal(calls, 2);
});

void test('ends Redis calls at a shared deadline', async () => {
  let calls = 0;
  const hang = () =>
    callRedis('get_state', () => {
      calls += 1;
      return new Promise<never>(() => undefined);
    });

  const startedAtMs = Date.now();
  await withRedisDeadline(startedAtMs + 30, async () => {
    await assert.rejects(hang(), RedisTimeoutError);
    await assert.rejects(hang(), RedisTimeoutError);
    await withRedisDeadline(undefined, async () => {
      assert.equal(await callRedis('get_state', async () => 'value'), 'value');
    });
  });

  assert.ok(Date.now() - startedAtMs < 1_000);
  assert.equal(calls, 1);
});
