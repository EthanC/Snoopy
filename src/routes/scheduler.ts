import { Hono } from 'hono';
import {
  context,
  type TaskRequest,
  type TaskResponse,
} from '@devvit/web/server';
import { errorFields, log } from '../core/logger.ts';
import { pollDueWatches } from '../core/poller.ts';
import { cleanupAllSeen, recordFailure } from '../core/storage.ts';

export const schedulerRoutes = new Hono();

schedulerRoutes.post('/poll-watchlist', async (c) => {
  const startedAt = Date.now();
  try {
    await c.req.json<TaskRequest>().catch(() => undefined);
    const summary = await pollDueWatches(context.subredditName, startedAt);
    log.info('scheduler_poll_complete', {
      selected: summary.selected,
      completed: summary.completed,
      failed: summary.failed,
      skipped: summary.skipped,
      deferred: summary.deferred,
      budgetExhausted: summary.budgetExhausted,
      durationMs: Date.now() - startedAt,
    });
    return c.json<TaskResponse>({}, 200);
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const repeated = await recordFailure().catch(() => true);
    log[repeated ? 'error' : 'warn']('scheduler_poll_failed', {
      ...errorFields(error),
      durationMs,
      repeated,
    });
    return c.json<TaskResponse>({}, 500);
  }
});

schedulerRoutes.post('/cleanup-seen', async (c) => {
  const startedAt = Date.now();
  try {
    await c.req.json<TaskRequest>().catch(() => undefined);
    const { watches, failed } = await cleanupAllSeen(startedAt);
    log[failed > 0 ? 'warn' : 'info']('scheduler_cleanup_complete', {
      watches,
      failed,
      durationMs: Date.now() - startedAt,
    });
    return c.json<TaskResponse>({}, 200);
  } catch (error) {
    log.error('scheduler_cleanup_failed', {
      ...errorFields(error),
      durationMs: Date.now() - startedAt,
    });
    return c.json<TaskResponse>({}, 500);
  }
});
