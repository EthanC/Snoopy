import { deliverToDiscord, DISCORD_TIMEOUT_MS } from './discord.ts';
import { isAfterCursor, updateCursor } from './cursor.ts';
import { errorFields, log } from './logger.ts';
import { fetchRedditHistory, resolveCommentParent } from './reddit-history.ts';
import { withRedisDeadline } from './redis-call.ts';
import {
  LockExpiredError,
  acquirePollLock,
  assertLockActive,
  cleanupSeen,
  getDueUsernames,
  getPollLockAgeMs,
  getState,
  getWatch,
  isActivitySeen,
  markActivitySeen,
  recordFailure,
  releasePollLock,
  saveState,
  scheduleWatch,
  unscheduleWatch,
} from './storage.ts';
import {
  MIN_INTERVAL_SECONDS,
  POLL_ACTIVITY_BATCH_SIZE,
  type RedditActivity,
  type WatchConfig,
  type WatchState,
} from './types.ts';
import { isSubredditMatch } from './validation.ts';

const SCHEDULER_BUDGET_MS = 20_000;
const POLL_CONCURRENCY = 4;
const PERSISTENCE_RESERVE_MS = 500;
// Devvit ends a request at 30 seconds. Polling stops calling Redis this long after
// the budget, lock releases end a little later, and the rest is left to send logs.
const REDIS_GRACE_MS = 4_000;
const RELEASE_GRACE_MS = 6_500;
// Reddit is only blamed for a timeout if it had at least this long to respond.
const REDDIT_FAIR_TIMEOUT_MS = 5_000;

export type PollUserOutcome = 'completed' | 'deferred' | 'failed' | 'skipped';
export type PollSummary = {
  selected: number;
  completed: number;
  failed: number;
  skipped: number;
  deferred: number;
  budgetExhausted: boolean;
};

type PollProgress = {
  step: 'load_watch' | 'fetch_history' | 'process_activity' | 'save_results';
  startedAtMs: number;
  // Counted as soon as Discord accepts a message, before it is marked seen, so a
  // failure with deliveries may be followed by a duplicate.
  delivered: number;
  // False for the first users of a run. If they are short on time, Redis was slow
  // rather than the run being busy, and deferring them could repeat every run.
  deferrable: boolean;
  repeatedFailure?: boolean | undefined;
};

// A single brief failure recovers on the next run, so it is only a warning. A
// failure that cannot be recorded means storage is still down, so it counts as
// repeated. Recording is skipped when the request is running out of time.
async function logPollFailure(
  event: string,
  error: unknown,
  username: string,
  deadlineMs: number,
  progress: PollProgress
): Promise<void> {
  const fields = {
    ...errorFields(error, progress.step),
    delivered: progress.delivered,
    durationMs: Date.now() - progress.startedAtMs,
  };
  progress.repeatedFailure ??=
    Date.now() >= deadlineMs ||
    (await recordFailure(username).catch(() => true));
  const level = progress.repeatedFailure ? 'error' : 'warn';
  log[level](event, { ...fields, repeated: progress.repeatedFailure });
}

// Users polled at the same time may share a webhook. Sending their messages one
// at a time keeps them in order and within Discord's per-webhook rate limit.
const webhookQueues = new Map<string, Promise<unknown>>();

async function inWebhookOrder<T>(
  webhookUrl: string,
  send: () => Promise<T>
): Promise<T> {
  const previous = webhookQueues.get(webhookUrl) ?? Promise.resolve();
  const result = previous.then(send);
  const settled = result.catch(() => undefined);
  webhookQueues.set(webhookUrl, settled);
  void settled.then(() => {
    if (webhookQueues.get(webhookUrl) === settled) {
      webhookQueues.delete(webhookUrl);
    }
  });
  return result;
}

export function activityMatches(
  config: WatchConfig,
  activity: RedditActivity
): boolean {
  const filters =
    activity.type === 'post' ? config.postSubreddits : config.commentSubreddits;
  return isSubredditMatch(filters, activity.subredditName);
}

async function persistPollResult(
  username: string,
  config: WatchConfig,
  state: WatchState,
  lockToken: string,
  options: {
    deadlineMs: number;
    backlog: boolean;
    retryAfterSeconds?: number | undefined;
  }
): Promise<void> {
  assertLockActive(lockToken);
  await saveState(username, state);
  const currentTime = Date.now();
  const delaySeconds =
    options.retryAfterSeconds !== undefined
      ? Math.max(MIN_INTERVAL_SECONDS, options.retryAfterSeconds)
      : options.backlog
        ? MIN_INTERVAL_SECONDS
        : config.intervalSeconds;
  assertLockActive(lockToken);
  await scheduleWatch(username, currentTime + delaySeconds * 1_000);
  // The daily cleanup covers this when a run is short on time.
  if (Date.now() < options.deadlineMs) await cleanupSeen(username, currentTime);
}

async function pollLocked(
  username: string,
  deadlineMs: number,
  sourceSubredditName: string,
  lockToken: string,
  progress: PollProgress
): Promise<PollUserOutcome> {
  const config = await getWatch(username);
  if (!config) {
    await cleanupSeen(username, Date.now());
    assertLockActive(lockToken);
    await unscheduleWatch(username);
    return 'skipped';
  }

  if (!config.notificationsEnabled) {
    await cleanupSeen(username, Date.now());
    assertLockActive(lockToken);
    await unscheduleWatch(username);
    return 'skipped';
  }

  const state = await getState(username);
  const fallbackCursorMs = Math.floor(Date.now() / 1_000) * 1_000;
  if (state.postCursorMs === 0) {
    state.postCursorMs = fallbackCursorMs;
    state.postCursorIds = [];
  }
  if (state.commentCursorMs === 0) {
    state.commentCursorMs = fallbackCursorMs;
    state.commentCursorIds = [];
  }
  state.lastPollAtMs = Date.now();

  if (state.webhookBlocked) {
    progress.step = 'save_results';
    await persistPollResult(username, config, state, lockToken, {
      deadlineMs,
      backlog: false,
    });
    return 'skipped';
  }

  let retryAfterSeconds: number | undefined;
  let deliveryFailed = false;
  let activityRejected = false;
  let backlog: boolean;
  let ignored = 0;

  try {
    const deliveryDeadlineMs =
      deadlineMs - DISCORD_TIMEOUT_MS - PERSISTENCE_RESERVE_MS;
    if (Date.now() >= deliveryDeadlineMs) {
      return 'deferred';
    }
    progress.step = 'fetch_history';
    const fetchBudgetMs = deliveryDeadlineMs - Date.now();
    const history = await fetchRedditHistory(config, state, deliveryDeadlineMs);
    if (
      fetchBudgetMs < REDDIT_FAIR_TIMEOUT_MS &&
      history.failedTypes.length > 0 &&
      history.timedOutTypes.length === history.failedTypes.length
    ) {
      if (progress.deferrable) {
        // The run ran out of time. The user stays due and goes first next time.
        log.info('user_poll_deferred', {
          durationMs: Date.now() - progress.startedAtMs,
        });
        return 'deferred';
      }
      log.warn('user_poll_slow_start', { fetchBudgetMs });
    }
    progress.step = 'process_activity';
    const candidates = history.activities.filter((activity) =>
      isAfterCursor(state, activity)
    );
    backlog =
      history.failedTypes.length > 0 || history.saturatedTypes.length > 0;
    let handled = 0;

    for (const activity of candidates) {
      if (Date.now() >= deadlineMs - PERSISTENCE_RESERVE_MS) {
        backlog = true;
        break;
      }
      if (await isActivitySeen(username, activity.id)) {
        updateCursor(state, activity);
        continue;
      }
      if (handled >= POLL_ACTIVITY_BATCH_SIZE) {
        backlog = true;
        break;
      }
      handled += 1;

      if (
        activity.removed ||
        activity.spam ||
        !activityMatches(config, activity)
      ) {
        await markActivitySeen(username, activity.id, Date.now());
        updateCursor(state, activity);
        ignored += 1;
        continue;
      }

      if (Date.now() >= deliveryDeadlineMs) {
        backlog = true;
        break;
      }
      const notification = await resolveCommentParent(
        activity,
        deliveryDeadlineMs
      );
      // The time check runs after any wait for the webhook's earlier messages.
      const result = await inWebhookOrder(config.webhookUrl, async () =>
        Date.now() + DISCORD_TIMEOUT_MS + PERSISTENCE_RESERVE_MS > deadlineMs
          ? undefined
          : deliverToDiscord(
              config.webhookUrl,
              notification,
              sourceSubredditName
            )
      );
      if (!result) {
        backlog = true;
        break;
      }
      if (!result.ok) {
        if (result.kind === 'discard') {
          activityRejected = true;
          state.lastError = result.message;
          await markActivitySeen(username, activity.id, Date.now());
          updateCursor(state, activity);
          ignored += 1;
          log.warn('discord_activity_rejected', { kind: result.kind });
          continue;
        }
        deliveryFailed = true;
        backlog = true;
        state.lastError = result.message;
        state.webhookBlocked = result.kind === 'blocked';
        retryAfterSeconds =
          result.kind === 'retry' ? result.retryAfterSeconds : undefined;
        log.warn('discord_delivery_failed', {
          kind: result.kind,
          status: state.webhookBlocked ? 'blocked' : 'retry',
        });
        break;
      }

      progress.delivered += 1;
      await markActivitySeen(username, activity.id, Date.now());
      updateCursor(state, activity);
    }

    if (history.saturatedTypes.length > 0) {
      state.lastError = `Reddit ${history.saturatedTypes.join(' and ')} history exceeded the safe backlog. Disable notifications, save, then re-enable them to establish fresh baselines.`;
    } else if (history.failedTypes.length > 0) {
      state.lastError = `Reddit ${history.failedTypes.join(' and ')} history is temporarily unavailable.`;
    } else if (!deliveryFailed && !activityRejected) {
      state.lastSuccessAtMs = Date.now();
      state.lastError = undefined;
    }

    progress.step = 'save_results';
    await persistPollResult(username, config, state, lockToken, {
      deadlineMs,
      backlog,
      retryAfterSeconds,
    });
    log.info('user_poll_complete', {
      delivered: progress.delivered,
      ignored,
      candidates: candidates.length,
      partial: history.failedTypes.length > 0,
      saturated: history.saturatedTypes.length > 0,
      backlog,
      webhookBlocked: state.webhookBlocked,
      durationMs: Date.now() - progress.startedAtMs,
    });
    return deliveryFailed ||
      activityRejected ||
      history.failedTypes.length > 0 ||
      history.saturatedTypes.length > 0
      ? 'failed'
      : 'completed';
  } catch (error) {
    if (error instanceof LockExpiredError) throw error;
    state.lastError = 'Polling failed. Snoopy will retry automatically.';
    await logPollFailure(
      'user_poll_failed',
      error,
      username,
      deadlineMs,
      progress
    );
    // Past the budget, the user stays due and is retried on the next run.
    if (Date.now() < deadlineMs) {
      progress.step = 'save_results';
      await persistPollResult(username, config, state, lockToken, {
        deadlineMs,
        backlog: true,
      });
    }
    return 'failed';
  }
}

async function pollUser(
  username: string,
  deadlineMs: number,
  sourceSubredditName: string,
  progress: PollProgress
): Promise<PollUserOutcome> {
  const lockToken = await acquirePollLock(username);
  if (!lockToken) {
    log.warn('user_poll_skipped_locked', {
      lockAgeMs: await getPollLockAgeMs(username).catch(() => undefined),
    });
    return 'skipped';
  }

  const release = () =>
    withRedisDeadline(deadlineMs + RELEASE_GRACE_MS, () =>
      releasePollLock(username, lockToken)
    );
  let outcome: PollUserOutcome;
  try {
    outcome = await pollLocked(
      username,
      deadlineMs,
      sourceSubredditName,
      lockToken,
      progress
    );
  } catch (error) {
    // Report the original error even if the lock cannot be released either.
    await release().catch(() => undefined);
    throw error;
  }
  await release();
  return outcome;
}

export async function pollDueWatches(
  sourceSubredditName: string,
  startedAtMs = Date.now(),
  budgetMs = SCHEDULER_BUDGET_MS
): Promise<PollSummary> {
  const usernames = await getDueUsernames(startedAtMs);
  const summary: PollSummary = {
    selected: usernames.length,
    completed: 0,
    failed: 0,
    skipped: 0,
    deferred: 0,
    budgetExhausted: false,
  };
  const deadlineMs = startedAtMs + budgetMs;
  const workDeadlineMs =
    deadlineMs - DISCORD_TIMEOUT_MS - PERSISTENCE_RESERVE_MS;

  // Users are started in due order, so anyone left over goes first next time.
  const pending = usernames.entries();
  const pollNext = async (): Promise<void> => {
    for (const [index, username] of pending) {
      if (summary.budgetExhausted || Date.now() >= workDeadlineMs) {
        summary.budgetExhausted = true;
        return;
      }
      const progress: PollProgress = {
        step: 'load_watch',
        startedAtMs: Date.now(),
        delivered: 0,
        deferrable: index >= POLL_CONCURRENCY,
      };
      try {
        const outcome = await pollUser(
          username,
          deadlineMs,
          sourceSubredditName,
          progress
        );
        if (outcome === 'deferred') {
          summary.budgetExhausted = true;
          return;
        }
        summary[outcome] += 1;
      } catch (error) {
        summary.failed += 1;
        await logPollFailure(
          'user_poll_infrastructure_failed',
          error,
          username,
          deadlineMs,
          progress
        );
      }
    }
  };
  await withRedisDeadline(deadlineMs + REDIS_GRACE_MS, () =>
    Promise.all(Array.from({ length: POLL_CONCURRENCY }, pollNext))
  );
  summary.deferred =
    summary.selected - summary.completed - summary.failed - summary.skipped;
  return summary;
}
