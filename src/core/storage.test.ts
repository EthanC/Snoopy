import assert from 'node:assert/strict';
import test from 'node:test';
import { redis } from '@devvit/web/server';
import {
  LOCK_TTL_MS,
  LockExpiredError,
  acquirePollLock,
  assertLockActive,
  cleanupAllSeen,
  recordFailure,
} from './storage.ts';

void test('expires locks after the request limit and before the next poll', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  let expiresAtMs = 0;
  t.mock.method(
    redis,
    'set',
    async (_key: string, _value: string, options?: { expiration?: Date }) => {
      expiresAtMs = options?.expiration?.getTime() ?? 0;
      return 'OK';
    }
  );

  assert.ok(await acquirePollLock('example_user'));
  assert.equal(expiresAtMs - Date.now(), LOCK_TTL_MS);
  assert.ok(LOCK_TTL_MS > 30_000 && LOCK_TTL_MS < 60_000);
});

void test('recognizes its own lock when the first response is lost', async (t) => {
  let stored: string | undefined;
  let attempts = 0;
  t.mock.method(redis, 'get', async () => stored);
  t.mock.method(redis, 'set', async (_key: string, value: string) => {
    attempts += 1;
    if (stored !== undefined) return '';
    stored = value;
    throw new Error('response lost');
  });

  const token = await acquirePollLock('example_user');

  assert.equal(attempts, 2);
  assert.ok(token);
  assert.equal(token, stored);
  assert.equal(await acquirePollLock('example_user'), undefined);
});

void test('rejects writes once a lock may have expired', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  t.mock.method(redis, 'set', async () => 'OK');
  const token = await acquirePollLock('example_user');
  assert.ok(token);

  t.mock.timers.tick(30_000);
  assert.doesNotThrow(() => assertLockActive(token));
  t.mock.timers.tick(LOCK_TTL_MS - 30_000);
  assert.throws(() => assertLockActive(token), LockExpiredError);
});

void test('does not mistake a retried failure record for a repeat', async (t) => {
  let stored: string | undefined;
  let expiresAtMs = 0;
  let sets = 0;
  t.mock.method(redis, 'get', async () => stored);
  t.mock.method(
    redis,
    'set',
    async (_key: string, value: string, options?: { expiration?: Date }) => {
      sets += 1;
      stored = value;
      expiresAtMs = options?.expiration?.getTime() ?? 0;
      if (sets === 1) throw new Error('response lost');
      return 'OK';
    }
  );

  assert.equal(await recordFailure('example_user'), false);
  assert.equal(sets, 2);
  assert.ok(expiresAtMs > Date.now());
  assert.equal(await recordFailure('example_user'), true);
});

void test('cleans up every watch a few at a time and counts failures', async (t) => {
  const usernames = Array.from({ length: 30 }, (_, index) => `user_${index}`);
  t.mock.method(redis, 'zRange', async () =>
    usernames.map((member) => ({ member, score: 0 }))
  );
  let active = 0;
  let maxActive = 0;
  const track = async <T>(value: T): Promise<T> => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active -= 1;
    return value;
  };
  t.mock.method(redis, 'hGetAll', async (key: string) =>
    track({
      username: key.slice('snoopy:watch:'.length),
      webhookUrl: 'stored',
    })
  );
  const cleaned: string[] = [];
  t.mock.method(redis, 'zRemRangeByScore', async (key: string) => {
    await track(undefined);
    if (key === 'snoopy:seen:user_7') throw new Error('unavailable');
    cleaned.push(key.slice('snoopy:seen:'.length));
    return 0;
  });
  t.mock.method(redis, 'zCard', async () => 0);

  const result = await cleanupAllSeen(Date.now());

  assert.deepEqual(result, { watches: 30, failed: 1 });
  assert.deepEqual(
    cleaned.sort(),
    usernames.filter((username) => username !== 'user_7').sort()
  );
  assert.ok(maxActive > 1 && maxActive <= 8);
});
