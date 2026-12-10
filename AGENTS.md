# AGENTS.md

Snoopy is a Reddit Devvit app (`snoopy-app`) that lets subreddit moderators watch Reddit users and forward their new posts and comments to a per-user Discord webhook. It is headless: a Hono server, bundled by Vite into `dist/server/index.cjs`, that Devvit drives through menu actions, forms, scheduled tasks, and triggers. There is no client UI, Discord bot, or external backend. All state lives in the installation's Devvit Redis.

`README.md` is the user-facing documentation for setup, behavior, and releases. Update it when user-visible behavior changes.

## Commands

Use the Node version in `.nvmrc` (`package.json` requires Node 24 or later). Install dependencies with `npm ci`.

| Command                                                                                   | Purpose                                                                                                                     |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`                                                                           | Full gate: `tsc --build`, then `oxlint --type-aware src`, unit tests, and `vite build`. Run it before finishing any change. |
| `npm run test:unit`                                                                       | All `src/**/*.test.ts` files, run by Node's built-in test runner with type stripping                                        |
| `node --experimental-strip-types --no-warnings=ExperimentalWarning --test <file>.test.ts` | One test file                                                                                                               |
| `npx prettier --write <files>`                                                            | Formatting. `npm run check` does not check formatting.                                                                      |
| `npm run dev -- r/<subreddit>`                                                            | Live playtest. Requires `npm run login` and a test subreddit you moderate with fewer than 200 subscribers.                  |

Do not run `npm run deploy`, `npm run launch`, or `devvit upload`, `publish`, or `install` unless asked. They upload, publish, or install app versions.

## Layout

- `src/index.ts` mounts the route modules under `/internal`.
- `src/routes/` contains the HTTP handlers Devvit calls. Keep them thin.
  - `menu.ts`: menu actions that open forms or show toasts, plus the manual "Send notification" action.
  - `forms.ts`: form submissions. Every configuration change goes through this file.
  - `scheduler.ts`: cron tasks.
  - `triggers.ts`: install and upgrade events. They only log.
  - `flush-logs.ts`: middleware that waits up to 5 seconds for `log.*` entries to be sent before responding, because Devvit may stop the server once it responds.
- `src/core/` contains the domain logic.
  - `types.ts`: domain types and limits.
  - `validation.ts`: input parsing and normalization (`parseWatchInput`, `normalizeWebhookUrl`, `redactWebhookUrl`, `ValidationError`).
  - `configuration.ts`: pure watch create and update functions, revision tokens, and the rules for when baselines reset.
  - `forms.ts`: Devvit form definitions.
  - `storage.ts`: all Redis access, including locks and transactions.
  - `redis-call.ts`: `callRedis`, the 3-second timeout and single retry around Redis calls. Failures become a `RedisCallError` that names the failed step.
  - `poller.ts`: the scheduled polling loop and per-user delivery.
  - `reddit-history.ts`: Reddit listing reads, baselines, comment-parent resolution, and deadline helpers.
  - `reddit-media.ts`: maps inline image IDs to URLs from post HTML and galleries.
  - `cursor.ts`: timestamp-plus-ID cursors.
  - `discord.ts`: webhook verification, the Components V2 payload, and classification of HTTP results.
  - `error-category.ts`: maps errors to fixed log labels and numeric codes without exposing messages.
  - `logger.ts`: structured JSON logs, optionally forwarded to Discord.
  - `authorization.ts`: `requireModerator()`.

## Devvit Wiring

`devvit.json` and the route registrations must stay in sync:

- Each `menu.items[].endpoint` needs a matching `menu.post(...)` in `src/routes/menu.ts`.
- Each key under `forms` is the `showForm.name` that a handler returns, and its path needs a matching `forms.post(...)` in `src/routes/forms.ts`.
- `scheduler.tasks` maps to `src/routes/scheduler.ts`. `poll-watchlist` runs every minute and `cleanup-seen` runs daily.
- `triggers` maps to `src/routes/triggers.ts`.
- Outbound HTTP may reach only the hosts in `permissions.http.domains`. Add any new host there.

Menu and form handlers return HTTP 200 even on failure, with the error message shown as a toast (`UiResponse`). Scheduler handlers return 500 on unexpected failure.

For Devvit API questions, use the `devvit-docs` skill in `.agents/skills/devvit-docs`. `devvit` and the `@devvit/*` packages are pinned to one version, so upgrade them together. `reddit-history.ts` reads `iconImg` through `@devvit/protos` and `@devvit/shared-types` internals because the public User model omits it. Recheck that code after each Devvit upgrade.

## Security And Privacy

- Every menu and form handler calls `await requireModerator()` before doing anything else. `forUserType: "moderator"` in `devvit.json` only hides menu items and does not authorize requests.
- Treat webhook URLs as credentials:
  - Parse untrusted input with `parseWatchInput` or `normalizeWebhookUrl`. These accept only HTTPS URLs on `discord.com`, `canary.discord.com`, or `ptb.discord.com` with a strict path and only the `thread_id` and `with_components` parameters, and rewrite the host to `discord.com` (the only host in `permissions.http.domains`).
  - Call `verifyDiscordWebhook` before saving a new URL.
  - Display URLs only through `redactWebhookUrl`.
  - Form fields that hold URLs use `isSecret: true, scope: 'app'`.
  - Never put real webhook URLs in source, tests, or output. Tests use the fake URL `https://discord.com/api/webhooks/12345678901234567/${'a'.repeat(64)}`.
- `log.*` and `writeLogEntry` write fields verbatim to Devvit logs and may forward them to the logging webhook. Log an event name plus non-identifying fields only: counts, kinds, durations, and `errorFields(error)`. Never log usernames, webhook URLs, Reddit content, or error messages.
- Redis holds watch configuration, which includes a cached profile (display name, avatar, and bio), cursors, and processed IDs. Never store post or comment titles or bodies there.
- `discord.ts` sanitizes and escapes Reddit text before rendering it. Keep `allowed_mentions: { parse: [] }`. Content is marked sensitive (shown as a spoiler) when the author, post, or parent is NSFW, quarantined, or a spoiler, and also when that state can't be determined.

## Redis State

All keys are scoped to the installation. Values are strings: booleans are stored as `'1'` or `'0'`, and lists are joined with newlines.

| Key                         | Type   | Contents                                                                           |
| --------------------------- | ------ | ---------------------------------------------------------------------------------- |
| `snoopy:watchlist`          | zset   | Watched usernames, each with score 0                                               |
| `snoopy:due`                | zset   | Username scored by next poll time in ms. Absent while notifications are off.       |
| `snoopy:watch:<username>`   | hash   | `WatchConfig`                                                                      |
| `snoopy:state:<username>`   | hash   | `WatchState`: cursors, last poll, last success, last error, and `webhookBlocked`   |
| `snoopy:seen:<username>`    | zset   | Processed activity IDs scored by processing time. Trimmed to 30 days or 5,000 IDs. |
| `snoopy:lock:<username>`    | string | Per-user poll lock                                                                 |
| `snoopy:lock:configuration` | string | Global lock for configuration changes                                              |
| `snoopy:logging`            | hash   | `LoggingConfig`                                                                    |
| `snoopy:failure:<username>` | string | Marks a recent poll failure. Expires after 5 minutes.                              |
| `snoopy:scheduler-failure`  | string | Marks a recent scheduler failure. Expires after 5 minutes.                         |

Usernames in keys are normalized to lowercase. Reddit API calls use `displayUsername`, which keeps Reddit's casing.

There are no migrations, and installations keep their existing hashes across upgrades. The readers in `storage.ts` must therefore supply a default for any field that might be missing (see `getWatch` and `getLoggingConfig`). Adding a stored field means updating its type, the matching `*Fields` serializer, the reader's default, and any related form and parser.

## Concurrency

- Locks use `SET NX` with a 45-second expiry and no renewal. That outlasts Devvit's 30-second request limit but expires before the next one-minute run. Release compares the stored token before deleting. Call `assertLockActive` before writing watch configuration, state, or due times, so a request that Devvit paused and resumed cannot overwrite newer data.
- Configuration changes in `routes/forms.ts` take the configuration lock first, then the user's poll lock (`acquireMutationLocks`), and release them in reverse order. Keep that order. Polling and manual sends take only the user's lock.
- Edit and remove forms send a revision (`username|createdAtMs|updatedAtMs`) as the select value. A submission is rejected when `isCurrentRevision` fails, so every write to a watch must update `updatedAtMs`.
- `saveWatchWithState` and `removeWatch` run as `WATCH`/`MULTI` transactions. An `exec` result of `null` means another write changed the watch first.
- Discord delivery and the Redis checkpoint are separate steps, so delivery is at-least-once. Duplicate messages are acceptable. Skipped activity is not.

## Polling And Baselines

- Each minute, `pollDueWatches` polls the users whose `snoopy:due` time has passed, oldest first and up to four at a time (`POLL_CONCURRENCY`), within a 20-second budget. Deliveries to the same webhook URL are sent one at a time (`inWebhookOrder`). Each Discord request times out after 10 seconds, and 500 ms are reserved for saving state. Each `callRedis` operation times out after 3 seconds, because Devvit ends a request after 30 seconds without running `finally` blocks. A call that fails before then is retried once, so its operation must be safe to repeat. `pollDueWatches` also sets a shared deadline with `withRedisDeadline`: polling stops calling Redis 24 seconds into a run, lock releases end by 26.5 seconds, and the remaining time is for sending logs. Transactions are not wrapped. When a Reddit call misses its deadline, Snoopy stops waiting for it, but the call itself keeps running.
- Each run handles at most 20 unseen activities per user (`POLL_ACTIVITY_BATCH_SIZE`). Anything left over is backlog, and a backlog reschedules the user 60 seconds later instead of after their configured interval.
- If a Reddit history read hits the run's deadline after starting with less than 5 seconds left, a user outside the run's first four is deferred: nothing is saved, and the unchanged due time puts them first in the next run. The first four users are never deferred, so slow Redis cannot defer a user on every run. Any other failed history read counts as a Reddit failure.
- `recordFailure` marks each failed poll for 5 minutes. A first failure is logged as `warn`. A repeat, or one that cannot be recorded, is logged as `error`.
- Posts and comments have independent cursors. Each cursor holds the newest `createdAt` time in ms plus the IDs created at exactly that time (`cursor.ts`). Activity is processed oldest first. A cursor advances only past activity that was delivered, discarded, filtered out, or already seen.
- History reads fetch up to 1,000 items per type, requesting one extra to detect overflow. When a type has more than 1,000 items since its cursor, that cursor stops advancing until a moderator disables and re-enables notifications to set a new baseline.
- Removed or spam activity, and activity outside a subreddit filter, is marked seen without being sent.
- A new watch starts from a baseline at the user's newest existing activity, so older activity is never sent. On edit, a cursor resets only when notifications are re-enabled or its activity type is newly enabled (`watchNeedsBaseline`, `updateStateForEdit`). Edits to filters, intervals, or webhooks must not reset cursors or replay history.

## Discord Delivery

`deliverToDiscord` returns either `{ ok: true }` or one of these failures:

- `retry`: a network error, 408, 409, 425, 5xx, or 429. For a 429, `retryAfterSeconds` sets the next delay, with a minimum of 60 seconds. A retry ends that user's run.
- `blocked`: a 401, 403, or 404, or a 400 with Discord code 220001 (a forum channel without a `thread_id`). This sets `webhookBlocked`, and polling skips the user until a moderator saves a webhook that passes verification or a manual send succeeds.
- `discard`: any other 4xx. The activity is marked seen and polling continues.

`discord.test.ts` covers these payload requirements:

- Components V2: `flags: 1 << 15` and `with_components=true`.
- `wait=true`, so Discord confirms each send.
- `redirect: 'error'`.
- Mentions disabled.
- At most 4,000 characters of text across all text components.
- At most 27 body components, so the message stays within Discord's limit of 40.
- At most 10 items per media gallery.

Messages to the logging webhook are plain `content`, limited to 2,000 characters.

## Code Conventions

- Code is ESM TypeScript with `strict`, `exactOptionalPropertyTypes`, and `noUncheckedIndexedAccess`. Declare optional fields as `?: T | undefined`, and handle the possibly undefined result of indexed reads.
- Use `import type` for type-only imports. Write relative runtime imports with the `.ts` extension. Node's type stripping requires it in every module a test loads, and Vite accepts either form.
- Oxlint enforces `typescript/no-floating-promises`. Prefix intentional fire-and-forget calls with `void`, as with `log.*` and `void test(...)`.
- Prettier settings: single quotes, ES5 trailing commas, and `quoteProps: preserve`.
- Throw user-facing errors as `ValidationError` or `Error` with a complete sentence. Routes show `error.message` as the toast, so it must never contain a webhook URL.
- Keep pure logic in `src/core`, and pass in dependencies where practical, such as `fetchImpl` in `discord.ts` and explicit `nowMs` and `deadlineMs` values.

## Testing

- Tests sit next to their source as `*.test.ts` files and use `node:test` (`void test(...)`) with `node:assert/strict`.
- Devvit APIs are mocked in-process. Mock methods on the `reddit` and `redis` objects from `@devvit/web/server` with `t.mock.method`. For Discord, mock `globalThis.fetch` the same way or pass a `fetchImpl`.
- Route tests call `menu.request(...)` or `forms.request(...)` inside `runWithContext(...)`, passing a request context. See `src/routes/forms.test.ts`.
- `scheduler.ts` has no tests yet.
- Add or extend tests with each behavior change. `npm run check` must pass.

## Commits And CI

- Commit messages follow Conventional Commits: `feat:`, `fix:`, `chore:`, or `ci:`, then a lowercase imperative summary.
- `.github/workflows/deploy.yml` runs on every push to any branch. It runs `npm run deploy` (all checks, then `devvit upload`) and then installs the app on the test subreddit named by the `DEVVIT_SUBREDDIT` secret. Each push therefore ships a new private app version, so do not push unless asked. CI uses Node from `.nvmrc` and npm 12.2.3.
