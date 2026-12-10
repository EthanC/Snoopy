import type { MiddlewareHandler } from 'hono';
import { flushLogs } from '../core/logger.ts';

const MAX_FLUSH_MS = 5_000;
// Leaves time to respond before Devvit's 30-second request limit.
const REQUEST_BUDGET_MS = 28_000;

// Devvit may stop the server once it responds, so wait for logs to be sent.
export const flushLogsBeforeResponse: MiddlewareHandler = async (_c, next) => {
  const startedAtMs = Date.now();
  await next();
  const remainingMs = REQUEST_BUDGET_MS - (Date.now() - startedAtMs);
  await flushLogs(Math.min(MAX_FLUSH_MS, remainingMs));
};
