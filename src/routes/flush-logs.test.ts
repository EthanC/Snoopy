import assert from 'node:assert/strict';
import test from 'node:test';
import { redis } from '@devvit/web/server';
import { Hono } from 'hono';
import { flushLogs, log } from '../core/logger.ts';
import { flushLogsBeforeResponse } from './flush-logs.ts';

const webhook = `https://discord.com/api/webhooks/12345678901234567/${'a'.repeat(64)}`;

void test('sends logs before responding', async (t) => {
  let sent = false;
  t.mock.method(console, 'error', () => undefined);
  t.mock.method(redis, 'hGetAll', async () => ({
    level: 'error',
    webhookUrl: webhook,
  }));
  t.mock.method(globalThis, 'fetch', async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    sent = true;
    return new Response('{}', { status: 200 });
  });
  const app = new Hono();
  app.use(flushLogsBeforeResponse);
  app.post('/', (c) => {
    log.error('test_event');
    return c.json({});
  });

  const response = await app.request('/', { method: 'POST' });

  assert.equal(response.status, 200);
  assert.equal(sent, true);
});

void test('stops waiting for logs that take too long', async (t) => {
  let finish: (() => void) | undefined;
  t.mock.method(console, 'error', () => undefined);
  t.mock.method(
    redis,
    'hGetAll',
    () =>
      new Promise((resolve) => {
        finish = () => resolve({});
      })
  );
  log.error('test_event');

  await flushLogs(10);

  assert.ok(finish);
  finish();
  await flushLogs(1_000);
});
