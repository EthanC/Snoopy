import { deliverLogToDiscord } from './discord.ts';
import { categorizeError } from './error-category.ts';
import { RedisCallError, withRedisDeadline } from './redis-call.ts';
import { getLoggingConfig } from './storage.ts';
import type { LogLevel } from './types.ts';

type LogFields = Record<string, boolean | number | string | undefined>;
type LogOptions = {
  upgradeEvent?: boolean;
};
const MAX_DISCORD_CONTENT_LENGTH = 2_000;
const LEVEL_PRIORITY: Record<LogLevel, number> = {
  info: 0,
  warn: 1,
  error: 2,
};

export function formatLogMessage(entry: string): string {
  const prefix = '```json\n';
  const suffix = '\n```';
  const limit = MAX_DISCORD_CONTENT_LENGTH - prefix.length - suffix.length;
  const safe = entry.replace(/```/g, '``\u200b`');
  if (safe.length <= limit) return `${prefix}${safe}${suffix}`;

  let truncated = safe.slice(0, limit - 3);
  const finalCodeUnit = truncated.charCodeAt(truncated.length - 1);
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) {
    truncated = truncated.slice(0, -1);
  }
  return `${prefix}${truncated}...${suffix}`;
}

export async function forwardLogEntry(
  level: LogLevel,
  entry: string,
  options: LogOptions = {}
): Promise<void> {
  try {
    // Logs written after a request's Redis deadline must still be forwarded.
    const config = await withRedisDeadline(undefined, getLoggingConfig);
    if (
      !config ||
      (options.upgradeEvent
        ? !config.upgradeEventsEnabled
        : LEVEL_PRIORITY[level] < LEVEL_PRIORITY[config.level])
    ) {
      return;
    }
    await deliverLogToDiscord(config.webhookUrl, formatLogMessage(entry));
  } catch {
    // Logging must not interrupt moderation actions or scheduled polling.
  }
}

export async function writeLogEntry(
  level: LogLevel,
  event: string,
  fields: LogFields = {},
  options: LogOptions = {}
): Promise<void> {
  const entry = JSON.stringify({
    ...fields,
    timestamp: new Date().toISOString(),
    level,
    event,
  });

  if (level === 'error') console.error(entry);
  else if (level === 'warn') console.warn(entry);
  else console.info(entry);

  await forwardLogEntry(level, entry, options);
}

const pendingEntries = new Set<Promise<void>>();

function write(level: LogLevel, event: string, fields: LogFields): void {
  const entry = writeLogEntry(level, event, fields).finally(() => {
    pendingEntries.delete(entry);
  });
  pendingEntries.add(entry);
}

export async function flushLogs(timeoutMs: number): Promise<void> {
  if (pendingEntries.size === 0 || timeoutMs <= 0) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(pendingEntries),
    new Promise<void>((resolve) => {
      timeout = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timeout);
}

export const log = {
  info: (event: string, fields: LogFields = {}) => write('info', event, fields),
  warn: (event: string, fields: LogFields = {}) => write('warn', event, fields),
  error: (event: string, fields: LogFields = {}) =>
    write('error', event, fields),
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

// Describes an error for logs without its message, which may hold private data.
export function errorFields(error: unknown, step?: string): LogFields {
  return {
    errorType: errorName(error),
    ...categorizeError(error),
    step: error instanceof RedisCallError ? error.step : step,
  };
}
