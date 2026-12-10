import assert from 'node:assert/strict';
import test from 'node:test';
import { redis } from '@devvit/web/server';
import {
  LOCK_TTL_MS,
  LockExpiredError,
  acquirePollLock,
  assertLockActive,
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
