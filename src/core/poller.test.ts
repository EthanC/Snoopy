import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { reddit, redis } from '@devvit/web/server';
import { flushLogs } from './logger.ts';
import { pollDueWatches } from './poller.ts';
import { redditUserProfile } from './reddit-history.ts';
import { LOCK_TTL_MS } from './storage.ts';

const USERNAME = 'example_user';
const LOCK_KEY = `snoopy:lock:${USERNAME}`;
const STATE_KEY = `snoopy:state:${USERNAME}`;
const CREATED_AT_MS = 1_700_000_000_000;
const webhook = `https://discord.com/api/webhooks/12345678901234567/${'a'.repeat(64)}`;

function setup(t: TestContext) {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>([
    [
      `snoopy:watch:${USERNAME}`,
      {
        username: USERNAME,
        webhookUrl: webhook,
        notificationsEnabled: '1',
        postsEnabled: '1',
        commentsEnabled: '0',
        intervalSeconds: '60',
        createdAtMs: '100',
        updatedAtMs: '100',
      },
    ],
    [
      STATE_KEY,
      {
        postCursorMs: String(CREATED_AT_MS - 1_000),
        commentCursorMs: String(CREATED_AT_MS - 1_000),
      },
    ],
  ]);
  const seen = new Set<string>();

  t.mock.method(
    redis,
    'set',
    async (key: string, value: string, options?: { nx?: boolean }) => {
      if (options?.nx && strings.has(key)) return '';
      strings.set(key, value);
      return 'OK';
    }
  );
  t.mock.method(redis, 'get', async (key: string) => strings.get(key));
  t.mock.method(redis, 'del', async (...keys: string[]) => {
    for (const key of keys) strings.delete(key);
  });
  t.mock.method(redis, 'hGetAll', async (key: string) => ({
    ...hashes.get(key),
  }));
  const hSet = t.mock.method(
    redis,
    'hSet',
    async (key: string, fields: Record<string, string>) => {
      hashes.set(key, { ...hashes.get(key), ...fields });
      return 0;
    }
  );
  t.mock.method(redis, 'zRange', async () => [{ member: USERNAME, score: 0 }]);
  const zAdd = t.mock.method(
    redis,
    'zAdd',
    async (key: string, ...members: { member: string }[]) => {
      if (key.startsWith('snoopy:seen:')) {
        for (const { member } of members) seen.add(member);
      }
      return members.length;
    }
  );
  const zScore = t.mock.method(
    redis,
    'zScore',
    async (_key: string, member: string) => (seen.has(member) ? 1 : undefined)
  );
  t.mock.method(redis, 'zRemRangeByScore', async () => 0);
  t.mock.method(redis, 'zCard', async () => seen.size);

  t.mock.method(reddit, 'getUserByUsername', async () => undefined);
  t.mock.method(redditUserProfile, 'getAvatarUrl', async () => undefined);
  t.mock.method(
    reddit,
    'getPostsByUser',
    () =>
      (async function* () {
        yield {
          id: 't3_new',
          authorName: 'Example_User',
          createdAt: new Date(CREATED_AT_MS),
          subredditName: 'news',
          title: 'Title',
          permalink: '/r/news/comments/new/title/',
          url: 'https://reddit.com/r/news/comments/new/title/',
          removed: false,
          spam: false,
        };
      })() as never
  );
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async (_input: URL | RequestInfo, _init?: RequestInit) =>
      new Response('{}', { status: 200 })
  );
  const logs: Record<string, unknown>[] = [];
  for (const method of ['info', 'warn', 'error'] as const) {
    t.mock.method(console, method, (entry: string) => {
      logs.push(JSON.parse(entry) as Record<string, unknown>);
    });
  }

  return { strings, hashes, seen, hSet, zAdd, zScore, fetch, logs };
}

void test('delivers new activity, saves state, and releases the lock', async (t) => {
  const { strings, hashes, seen, fetch } = setup(t);

  const summary = await pollDueWatches('test');

  assert.equal(summary.completed, 1);
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(seen.has('t3_new'));
  assert.equal(hashes.get(STATE_KEY)?.postCursorMs, String(CREATED_AT_MS));
  assert.equal(strings.has(LOCK_KEY), false);
});

void test('does not save state after its lock expires', async (t) => {
  const { hSet, zAdd, fetch, logs } = setup(t);
  const startedAtMs = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: startedAtMs });
  fetch.mock.mockImplementation(async () => {
    t.mock.timers.tick(LOCK_TTL_MS);
    return new Response('{}', { status: 200 });
  });

  // A long budget keeps the run's own deadlines out of the way.
  const summary = await pollDueWatches('test', startedAtMs, 120_000);

  assert.equal(summary.failed, 1);
  assert.equal(hSet.mock.callCount(), 0);
  assert.equal(
    zAdd.mock.calls.some((call) => call.arguments[0] === 'snoopy:due'),
    false
  );
  assert.deepEqual(
    logs.map(({ event, errorType, step }) => ({ event, errorType, step })),
    [
      {
        event: 'user_poll_infrastructure_failed',
        errorType: 'LockExpiredError',
        step: 'save_results',
      },
    ]
  );
});

void test('logs the Redis step that failed and releases the lock', async (t) => {
  const { strings, zScore, logs } = setup(t);
  zScore.mock.mockImplementation(async () => {
    throw new Error('14 UNAVAILABLE: private detail');
  });

  const summary = await pollDueWatches('test');

  assert.equal(summary.failed, 1);
  assert.equal(strings.has(LOCK_KEY), false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.event, 'user_poll_failed');
  assert.equal(logs[0]?.step, 'check_seen');
  assert.equal(logs[0]?.category, 'unavailable');
  assert.equal(logs[0]?.code, 14);
  assert.doesNotMatch(JSON.stringify(logs), /private detail|example_user/i);
});

void test('logs how long a failed poll ran and what it delivered', async (t) => {
  const { zAdd, logs } = setup(t);
  zAdd.mock.mockImplementation(async (key: string) => {
    if (key.startsWith('snoopy:seen:')) throw new Error('unavailable');
    return 0;
  });

  await pollDueWatches('test');

  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.event, 'user_poll_failed');
  assert.equal(logs[0]?.step, 'mark_seen');
  assert.equal(logs[0]?.delivered, 1);
  assert.equal(typeof logs[0]?.durationMs, 'number');
});

void test('logs the age of the lock that blocked a poll', async (t) => {
  const { strings, fetch, logs } = setup(t);
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  strings.set(LOCK_KEY, `${nowMs - 12_000}:other-request`);

  const summary = await pollDueWatches('test', nowMs);

  assert.equal(summary.skipped, 1);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(logs[0]?.event, 'user_poll_skipped_locked');
  assert.equal(logs[0]?.lockAgeMs, 12_000);
  assert.equal(strings.get(LOCK_KEY), `${nowMs - 12_000}:other-request`);
});

void test('logs one failure as a warning and repeated failures as errors', async (t) => {
  const { zScore, logs } = setup(t);
  zScore.mock.mockImplementation(async () => {
    throw new Error('unavailable');
  });

  await pollDueWatches('test');
  await pollDueWatches('test');

  assert.deepEqual(
    logs.map(({ event, level, repeated }) => ({ event, level, repeated })),
    [
      { event: 'user_poll_failed', level: 'warn', repeated: false },
      { event: 'user_poll_failed', level: 'error', repeated: true },
    ]
  );
});

void test('logs an error when storage is too broken to record a failure', async (t) => {
  const { logs } = setup(t);
  for (const method of ['get', 'set', 'hGetAll'] as const) {
    t.mock.method(redis, method, async () => {
      throw new Error('unavailable');
    });
  }

  await pollDueWatches('test');

  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.event, 'user_poll_infrastructure_failed');
  assert.equal(logs[0]?.level, 'error');
  assert.equal(logs[0]?.step, 'acquire_lock');
});

void test('defers only users that started late in a busy run', async (t) => {
  const { strings, hashes, logs } = setup(t);
  const usernames = Array.from({ length: 5 }, (_, index) => `user_${index}`);
  for (const username of usernames) {
    hashes.set(`snoopy:watch:${username}`, {
      ...hashes.get(`snoopy:watch:${USERNAME}`),
      username,
    });
    hashes.set(`snoopy:state:${username}`, { ...hashes.get(STATE_KEY) });
  }
  t.mock.method(redis, 'zRange', async () =>
    usernames.map((member) => ({ member, score: 0 }))
  );
  t.mock.method(
    reddit,
    'getPostsByUser',
    () =>
      ({
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise(() => undefined),
        }),
      }) as never
  );
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });

  // Leaves 50 ms of the 20-second budget for Reddit.
  const summary = await pollDueWatches('test', nowMs - 9_450);

  // The first four had the whole run, so their timeouts count as failures.
  assert.equal(summary.failed, 4);
  assert.equal(summary.deferred, 1);
  assert.equal(summary.budgetExhausted, true);
  assert.match(
    hashes.get('snoopy:state:user_0')?.lastError ?? '',
    /history is temporarily unavailable/
  );
  assert.equal(hashes.get('snoopy:state:user_4')?.lastError, undefined);
  assert.equal(strings.size, 0);
  assert.deepEqual(
    logs
      .map(({ event }) => event)
      .filter((event) => event !== 'user_poll_complete')
      .sort(),
    [
      'user_poll_deferred',
      'user_poll_slow_start',
      'user_poll_slow_start',
      'user_poll_slow_start',
      'user_poll_slow_start',
    ]
  );
});

void test('reports a Reddit error even when little time is left', async (t) => {
  const { hashes } = setup(t);
  t.mock.method(
    reddit,
    'getPostsByUser',
    () =>
      ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw new Error('unavailable');
          },
        }),
      }) as never
  );

  const summary = await pollDueWatches('test', Date.now() - 8_000);

  assert.equal(summary.failed, 1);
  assert.match(
    hashes.get(STATE_KEY)?.lastError ?? '',
    /history is temporarily unavailable/
  );
});

void test('polls every due user, at most four at a time', async (t) => {
  const { strings, hashes } = setup(t);
  const usernames = Array.from({ length: 10 }, (_, index) => `user_${index}`);
  for (const username of usernames) {
    hashes.set(`snoopy:watch:${username}`, {
      ...hashes.get(`snoopy:watch:${USERNAME}`),
      username,
    });
    hashes.set(`snoopy:state:${username}`, { ...hashes.get(STATE_KEY) });
  }
  t.mock.method(redis, 'zRange', async () =>
    usernames.map((member) => ({ member, score: 0 }))
  );
  const polled: string[] = [];
  let active = 0;
  let maxActive = 0;
  t.mock.method(reddit, 'getUserByUsername', async (username: string) => {
    polled.push(username);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return undefined;
  });

  const summary = await pollDueWatches('test');

  assert.equal(summary.completed, 10);
  assert.equal(summary.deferred, 0);
  assert.equal(summary.budgetExhausted, false);
  assert.deepEqual(polled.sort(), usernames);
  assert.equal(maxActive, 4);
  assert.equal(strings.size, 0);
});

void test('starts no more users once the work budget is spent', async (t) => {
  const { fetch } = setup(t);

  const summary = await pollDueWatches('test', Date.now() - 10_000);

  assert.equal(summary.deferred, 1);
  assert.equal(summary.budgetExhausted, true);
  assert.equal(fetch.mock.callCount(), 0);
});

void test('stops calling Redis late in a run but still unlocks and logs', async (t) => {
  // Entries from earlier tests must not be counted below.
  await flushLogs(1_000);
  const { strings, hashes, hSet, zScore, zAdd, fetch, logs } = setup(t);
  hashes.set('snoopy:logging', { level: 'warn', webhookUrl: webhook });
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  fetch.mock.mockImplementationOnce(async () => {
    // Discord answers 24.5 seconds into the run.
    t.mock.timers.tick(15_500);
    return new Response('{}', { status: 200 });
  });

  const summary = await pollDueWatches('test', nowMs - 9_000);
  await flushLogs(1_000);

  assert.equal(summary.failed, 1);
  assert.equal(zScore.mock.callCount(), 1);
  assert.equal(zAdd.mock.callCount(), 0);
  assert.equal(hSet.mock.callCount(), 0);
  assert.equal(strings.has(LOCK_KEY), false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.event, 'user_poll_failed');
  assert.equal(logs[0]?.step, 'mark_seen');
  assert.equal(logs[0]?.category, 'timeout');
  assert.equal(logs[0]?.delivered, 1);
  assert.equal(fetch.mock.callCount(), 2);
});

void test('sends to a shared webhook one message at a time', async (t) => {
  const { hashes, seen, fetch } = setup(t);
  const usernames = Array.from({ length: 4 }, (_, index) => `user_${index}`);
  for (const username of usernames) {
    hashes.set(`snoopy:watch:${username}`, {
      ...hashes.get(`snoopy:watch:${USERNAME}`),
      username,
    });
    hashes.set(`snoopy:state:${username}`, { ...hashes.get(STATE_KEY) });
  }
  t.mock.method(redis, 'zRange', async () =>
    usernames.map((member) => ({ member, score: 0 }))
  );
  t.mock.method(
    reddit,
    'getPostsByUser',
    ({ username }: { username: string }) =>
      (async function* () {
        yield {
          id: `t3_${username}`,
          authorName: username,
          createdAt: new Date(CREATED_AT_MS),
          subredditName: 'news',
          title: 'Title',
          permalink: '/r/news/comments/new/title/',
          url: 'https://reddit.com/r/news/comments/new/title/',
          removed: false,
          spam: false,
        };
      })() as never
  );
  let active = 0;
  let maxActive = 0;
  fetch.mock.mockImplementation(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return new Response('{}', { status: 200 });
  });

  const summary = await pollDueWatches('test');

  assert.equal(summary.completed, 4);
  assert.equal(fetch.mock.callCount(), 4);
  assert.equal(seen.size, 4);
  assert.equal(maxActive, 1);
});
