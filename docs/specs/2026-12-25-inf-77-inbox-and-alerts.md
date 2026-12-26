# See what needs me and get an alert on my phone

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-77](https://linear.app/kotor/issue/INF-77/see-what-needs-me-and-get-an-alert-on-my-phone)

## Goal & Outcome

Give Nathan one place—`sofa inbox`—to see everything in Sofa that needs his attention right now: expired model logins, workspaces waiting for an answer, crashed workspaces, triage proposals, failed prepared copies, and schedules or event rules auto-paused after repeated failures. Whenever a new item enters the inbox (or a workspace hits its event wake limit), Sofa sends a push notification to his phone through `ntfy` carrying only the item's kind and name—never prompts, questions, error messages, or secrets. Dealing with an item's cause removes it from the inbox automatically.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Shared contract (`packages/contract`):** additive `inbox.ts` (`InboxItemKindSchema`, `InboxItemSchema` including `workspaceKind: WorkspaceKindSchema.nullable()`, `InboxResponseSchema`) re-exported from `index.ts`. `MIN_CLI_VERSION` stays `'0.2.0'`.
  - **Computed inbox (`apps/api/src/inbox-store.ts`, `private-app.ts`):** `GET /v1/inbox` on `:8081` (behind `requireSupportedCli`), computed live with zero new tables or migrations, ordered by urgency and recency. Built with **phased source wiring** so it ships immediately on top of landed tables (`Workspace`, `Project`, `Schedule`) and later tickets (`INF-59` `ProviderToken`, `INF-75` `EventRule`, `INF-76` `workspace_proposed`) each plug in one query helper and one `alerter.notify(...)` call without blocking `INF-77`!
  - **`ntfy` alerter (`apps/api/src/alerts.ts`, `workspace-store.ts`, `internal-app.ts`, `main.ts`):**
    - Narrow, privacy-enforcing `Alerter` (`createAlerter(env)`) sending best-effort, non-blocking HTTP `POST` notifications (`AbortSignal.any([AbortSignal.timeout(5_000), shutdownController.signal])`, `redirect: 'error'`) when `SOFA_NTFY_URL` is configured, and logging locally when unset. Never logs raw `Error` objects (only `{ kind, origin, errorName, errorCode }`), cancels response bodies without reading them, and never interpolates URL/token values into startup errors.
    - Transition-only deduplication: add `OnWorkspaceWaiting` to `recordReport` (`workspace-store.ts` / `internal-app.ts`, locking only `Workspace` with `FOR NO KEY UPDATE` and merging its two `UPDATE`s into one), and wire `Alerter` in `main.ts` into `OnWorkspaceFailed` (INF-63), `OnPrepareFailed` (INF-66), `OnSchedulePaused` (INF-73), and subsequent Phase 1–4 hooks as they land (`OnProviderLoginNeeded`, `OnEventRulePaused`, `OnWorkspaceWakeLimit`, `OnWorkspaceProposed`).
  - **CLI (`apps/cli`):** `sofa inbox [--json]` (`apps/cli/src/inbox.ts`, `api.ts`, `cli.ts`) printing a compact table (`KIND`, `NAME`, `PROJECT`, `DETAIL`, `SINCE`, `ACTION`) or `"Inbox is empty."`.
- **In scope (`nat-e/klabs`):**
  - Optional `SopsSecret` `k8s/components/sofa/secrets/sofa-ntfy.yaml` (`Secret/sofa-ntfy`, `sync-wave: "-1"`) in `Namespace/sofa` only, referenced in `kustomization.yaml` once encrypted.
  - Optional `secretKeyRef` env vars (`SOFA_NTFY_URL`, `SOFA_NTFY_TOKEN`) on `Deployment/sofa-api` (`k8s/components/sofa/deployment_api.yaml`).
- **Out of scope:**
  - Database schema changes or Prisma migrations.
  - `CiliumNetworkPolicy` changes in `klabs` (assumes a public HTTPS TCP `443` `ntfy` host such as `https://ntfy.sh/...`, covered by INF-60's existing TCP `443` `toCIDRSet` egress).
  - Alert history, snoozing, acknowledgements, mobile web UI, or offline CLI caching for `sofa inbox`.

## Architecture & Boundaries

```mermaid
flowchart LR
  CLI["sofa CLI\nsofa inbox [--json]"] -->|"Tailscale HTTPS"| PRIV["private-app.ts (:8081)\nGET /v1/inbox"]

  subgraph cp ["apps/api (Node 26)"]
    PRIV --> INBOX["inbox-store.ts\nlistInbox() (read-only)"]
    HOOKS["Transition hooks\nrecordReport · markWorkspaceFailed\nprepare · schedule · rule\nproposal · provider · wake limit"] --> ALERTS["alerts.ts\nAlerter (privacy-safe Alert union,\n5s timeout, best-effort, drain)"]
  end

  PG[("Postgres 18\nWorkspace · Project · Schedule\n(+ ProviderToken · EventRule)")]
  NTFY["ntfy server\n(HTTPS POST, name + kind only)"]
  PHONE["Phone\n(ntfy app)"]

  INBOX -->|"parallel reads"| PG
  ALERTS -->|"TCP 443 (INF-60 egress)"| NTFY --> PHONE
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `packages/contract/src/inbox.ts` | `InboxItemKind`, `InboxItem` (with `workspaceKind`), `InboxResponse` Zod 4 schemas | Import Node/HTTP/Prisma; include CLI command strings or secrets |
| `apps/api/src/inbox-store.ts` | Live read-only `listInbox(database)` aggregating landed inbox sources, server-side single-line `detail` sanitization (`<= 120` chars), sorting by urgency + recency | Store inbox rows, mutate state, or return tokens/secrets |
| `apps/api/src/alerts.ts` | `Alert` union (structural identifiers only), `createAlerter(env)`, `ntfy` formatting, cap (`32`), `drain(2_000)` with `clearTimeout` + shutdown abort | Accept content fields; throw into callers; log raw `Error` objects, `ntfy` response bodies, `SOFA_NTFY_URL` topic paths, or `SOFA_NTFY_TOKEN` |
| `apps/api/src/workspace-store.ts` & `internal-app.ts` | Locking ONLY `Workspace` (`FOR NO KEY UPDATE`), single merged `UPDATE` in `recordReport`, detecting `waiting` entry transition and invoking `OnWorkspaceWaiting` post-commit | Join/lock `Project` on every 60 s heartbeat; fire alerts on repeated `waiting` heartbeats |
| `apps/api/src/main.ts` | Constructing `Alerter`, wiring transition hooks to `alerter.notify(...)`, draining after HTTP/reconciler/PgBoss stop on `SIGTERM`/`SIGINT` | Duplicate alert formatting or push logic outside `alerts.ts` |
| `apps/cli` (`inbox.ts`, `api.ts`, `cli.ts`) | `fetchInbox()`, `sofa inbox [--json]`, relative `SINCE` (`>= -60s` -> `'just now'`), `stripControls` + `60`-char `DETAIL`, and runnable `ACTION` hints | Cache inbox results or suggest `sofa retry` for non-retryable `job`/`triage` workspaces |
| `klabs/k8s/components/sofa` | Optional `SopsSecret` `sofa-ntfy.yaml` and optional env vars on `Deployment/sofa-api` | Mount `sofa-ntfy` in `sofa-workspaces` or `sofa-gateway`; widen network egress |

## Data Model & Interfaces

No database schema changes or migrations. Every inbox item is computed live from existing tables and disappears automatically once its cause is resolved.

### 1. Shared Contract (`packages/contract/src/inbox.ts`)

Strictly additive (`MIN_CLI_VERSION` stays `'0.2.0'`):

```ts
export const InboxItemKindSchema = z.enum([
  'provider_login',
  'workspace_waiting',
  'workspace_failed',
  'workspace_proposed',
  'prepare_failed',
  'schedule_paused',
  'rule_paused',
]);
export type InboxItemKind = z.infer<typeof InboxItemKindSchema>;

export const InboxItemSchema = z.object({
  kind: InboxItemKindSchema,
  /** The UUID of the workspace, project, schedule or rule, or the provider's name. */
  id: z.string(),
  /** The name of the workspace, project, schedule, rule or provider. */
  name: z.string(),
  /** The project's name, or null for cluster-wide items such as a provider login. */
  project: z.string().nullable(),
  /** The workspace kind when this item is a workspace, or null otherwise. */
  workspaceKind: WorkspaceKindSchema.nullable(),
  /** Short sanitized single-line context for the private CLI (never sent to ntfy). */
  detail: z.string().nullable(),
  /** The best-available timestamp when the item started needing attention. */
  since: z.iso.datetime(),
});
export type InboxItem = z.infer<typeof InboxItemSchema>;

export const InboxResponseSchema = z.object({
  items: z.array(InboxItemSchema),
});
export type InboxResponse = z.infer<typeof InboxResponseSchema>;
```

### 2. Computed `GET /v1/inbox` (`apps/api/src/inbox-store.ts`, `private-app.ts`)

Mounted on `:8081` under `/v1/inbox` (behind `requireSupportedCli`; `404` on `:8080` and `:8082`). Returns `200` `InboxResponse`, sorted by **urgency rank ascending**, then **`since` descending**, then **`id` ascending**:

| Rank | `kind` | Source query (phased wiring) | `id` / `name` / `project` | `detail` (server-sanitized, single-line, `<= 120` chars) | `since` (best-available, no-migration) | Leaves inbox when |
| --- | --- | --- | --- | --- | --- | --- |
| `0` | `provider_login` | `ProviderToken` (`INF-59`): `needsLogin = true` | `provider` / `provider` / `null` | `'Login expired'` | `updatedAt` | `sofa login <provider>` succeeds |
| `1` | `workspace_waiting` | `Workspace`: `state = 'running' AND agentState = 'waiting'` | `id` / `name` / `project.name` | `waitingFor` | `lastActiveAt` | Leaves `waiting`, sleeps/fails/archives |
| `2` | `workspace_failed` | `Workspace`: `state = 'failed'` | `id` / `name` / `project.name` | `failureReason` | `endedAt ?? updatedAt` | `retry`, `rm`, or 7d job expiry |
| `3` | `workspace_proposed` | `Workspace` (`INF-76`): `state = 'proposed'` | `id` / `name` / `project.name` | First non-empty line of `prompt` (`<= 120` chars) | `createdAt` | `sofa approve` or `sofa rm` |
| `4` | `prepare_failed` | `Project`: `prepareError IS NOT NULL` | `id` / `name` / `name` | `prepareError` | `updatedAt` | Next prepare succeeds |
| `5` | `schedule_paused` | `Schedule` (`INF-73`): `paused = true AND failuresInARow >= 3` | `id` / `name` / `project.name` | `'<N> failures in a row'` | `updatedAt` | `sofa schedules resume` or `rm` |
| `6` | `rule_paused` | `EventRule` (`INF-75`): `paused = true AND failuresInARow >= 3` | `id` / `label ?? '<source>/<eventType>'` / `project.name` | `'<N> failures in a row'` | `updatedAt` | `sofa rules resume <id>` or `rm` |

- **Server-side `detail` sanitization:** for `prompt`, pick the first non-empty trimmed line; for all `detail` values, strip `\p{Cc}` control chars (collapsing whitespace to single spaces), truncate surrogate-safely (`Array.from(text).slice(0, 120).join('')`), and return `null` if blank.
- **No-migration timestamp trade-off:** `workspace_waiting` uses `lastActiveAt` (advances only on keypresses/active tabs, not idle waiting heartbeats) and `prepare_failed` uses `Project.updatedAt`.
- **Phased source wiring:** `inbox-store.ts` isolates each source in its own small query helper combined via `Promise.all`; sources whose tables exist (`Workspace`, `Project`, plus `Schedule` once INF-73 merges) run immediately, and `INF-59` / `INF-75` / `INF-76` add their query helper + `alerter.notify(...)` hook when they land.

### 3. `ntfy` Push Alerter & Transition Hooks (`apps/api/src/alerts.ts`)

**Privacy-by-construction interface:**
- `Alert` discriminated union carries structural identifiers ONLY (never content fields):
  - 7 inbox-backed kinds: `provider_login`, `workspace_waiting`, `workspace_failed`, `workspace_proposed`, `prepare_failed`, `schedule_paused`, `rule_paused`.
  - 1 alert-only kind: `workspace_wake_limit` (`{ kind: 'workspace_wake_limit'; workspaceName: string; projectName: string }`, matching `docs/spec.md`'s 5-wake-up alert without creating a separate inbox row).
- Every interpolated identifier is stripped of `\p{Cc}` control chars before formatting `Title` and plain-text UTF-8 body.

**Strict startup validation & secret hygiene (`createAlerter(env, options?)`):**
- `SOFA_NTFY_URL` (optional): when unset/empty, local-log mode (`log.info('Alert', { kind, ... })`, zero HTTP calls). When set: reject `/[\s\p{Cc}\\]/u` before `new URL()`, require `url.protocol === 'https:'`, empty `username`/`password`/`search`/`hash`, no trailing `/`, and non-empty path segments (rejecting `/` and `///`). Never interpolate the URL value into startup error messages!
- `SOFA_NTFY_TOKEN` (optional): if set while `SOFA_NTFY_URL` is unset -> throw on startup; validate `/^[\x21-\x7e]+$/` (ASCII printable, no whitespace/control chars). Never interpolate the token into startup errors!
- **Delivery (`POST <SOFA_NTFY_URL>`):** `Content-Type: text/plain; charset=utf-8`, `Title`, `Priority` (`high` for `provider_login`/`workspace_failed`, `default` otherwise), `Tags`, `User-Agent: sofa-api`, optional `Authorization: Bearer <token>`, `redirect: 'error'`, `signal: AbortSignal.any([AbortSignal.timeout(5_000), shutdownController.signal])`.
- **Zero-leak logging:** always `await response.body?.cancel()` without reading `ntfy` error bodies; on catch, NEVER pass raw `Error` objects to `log.warn` (undici `fetch` errors can embed the secret topic URL) — log ONLY `{ kind, origin: url.origin, errorName, errorCode }` (or `{ kind, origin: url.origin, status }` on non-2xx).
- **Backpressure & clean shutdown:** cap concurrent in-flight requests at `32` (dropping and logging a warning if saturated). `drain(timeoutMs = 2_000)` loops until `inFlight.size === 0` or deadline, always calling `clearTimeout` on early completion, and aborts `shutdownController` on deadline so hung `fetch()` calls never delay Node exit. `main.ts` calls `await alerter.drain(2_000)` **after** HTTP servers, reconciler, and all `PgBoss` managers stop.

**Transition-only `recordReport` (`apps/api/src/workspace-store.ts`):**
- Locks ONLY `Workspace` (`select('state', 'agentState', 'version', 'name', 'projectId').forNoKeyUpdate()` — never joining/locking `Project` on every 60 s heartbeat!), returns `false` unless `previous.state` is `'starting' | 'running'`, merges `agentState` and `starting -> running` (`version: previous.version + 1`) into **one `UPDATE`**, and reads `project.name` from `AuthenticatedWorkspace` (or only when `enteredWaiting` is `true`).
- Fires `onWorkspaceWaiting` post-commit inside `try/catch` ONLY when `enteredWaiting = !(previous.state === 'running' && previous.agentState === 'waiting') && isNowRunning && agentState === 'waiting'` (silent on repeated `waiting` heartbeats or `waiting("Q1") -> waiting("Q2")`, re-alerts after `waiting -> working -> waiting`).

### 4. CLI (`apps/cli/src/inbox.ts`, `api.ts`, `cli.ts`)

| Command | Behavior |
| --- | --- |
| `sofa inbox [--json]` | Calls `GET /v1/inbox` (`fetchInbox`, always live, never cached). With `--json`, prints raw `InboxResponse`. Otherwise prints `"Inbox is empty."` or `formatTable` with `KIND`, `NAME`, `PROJECT`, `DETAIL`, `SINCE`, `ACTION`. |

- Reuses `stripControls` from `apps/cli/src/workspaces.ts` on every rendered cell, truncating `DETAIL` at `60` chars with `…` (or `'-'` if null).
- `SINCE`: treats minor future NTP skew (`>= -60_000 ms`) as `'just now'`, then `5m ago`, `2h ago`, `3d ago`, falling back to UTC `YYYY-MM-DD` for larger future skew.
- `ACTION` hints (computed client-side):
  - `provider_login` -> `sofa login <name>`
  - `workspace_waiting` -> `sofa attach <name>`
  - `workspace_failed` -> `sofa retry <name>` when `workspaceKind` is `'task' | 'desk'` (or `null`), and **`sofa rm <name>`** when `workspaceKind` is `'job' | 'triage'` (matching INF-73's non-retryable job rule!)
  - `workspace_proposed` -> `sofa approve <name>`
  - `prepare_failed` -> `sofa prepare <name>`
  - `schedule_paused` -> `sofa schedules resume <project>/<name>`
  - `rule_paused` -> `sofa rules resume <id>` (UUID, always unambiguous & shell-safe!)

### 5. `klabs` Manifests (`k8s/components/sofa/`)

- **`secrets/sofa-ntfy.yaml`:** optional `SopsSecret` (`sync-wave: "-1"`) in `Namespace/sofa` (`url`, optional `token`).
- **`deployment_api.yaml`:** `SOFA_NTFY_URL` and `SOFA_NTFY_TOKEN` (`optional: true` `secretKeyRef` to `Secret/sofa-ntfy`). Reuses INF-60's existing public TCP `443` `toCIDRSet` egress.

## Key Decisions & Assumed Defaults

**Decisions:**
- **Computed `GET /v1/inbox` with phased source wiring:** Zero sync bugs, zero migrations, and ships immediately on landed tables while later Phase 1–4 tickets plug in cleanly.
- **Structural-only `Alert` union + sanitized error logging (`{ kind, origin, errorName, errorCode }`) + `response.body?.cancel()`:** Guarantees zero untrusted content, topic paths, or tokens ever leak to `ntfy` or cluster logs.
- **Include `workspaceKind` on `InboxItemSchema` and use UUID for `sofa rules resume <id>`:** Keeps every CLI `ACTION` hint runnable and shell-safe (never suggesting `sofa retry` on a failed `job`).
- **Lock only `Workspace` (`FOR NO KEY UPDATE`) in `recordReport` with one merged `UPDATE`:** Avoids locking shared `Project` rows on 60 s heartbeats and eliminates `starting -> running` split-update races.
- **`workspace_wake_limit` is alert-only:** Matches `docs/spec.md` without introducing a non-inbox row.

**Assumed defaults:**
- **Urgency order:** `provider_login` > `workspace_waiting` > `workspace_failed` > `workspace_proposed` > `prepare_failed` > `schedule_paused` > `rule_paused`, then `since DESC, id ASC`.
- **Public HTTPS TCP `443` `ntfy` host** (e.g. `ntfy.sh`); `32` max concurrent in-flight requests; `2 s` shutdown drain with abort on deadline; `5 s` per-request timeout; zero retries.

## Acceptance Criteria (Test Gate)

**Automated checks & Vitest + Postgres 18 tests (`nat-e/sofa`, `pnpm check` & `pnpm test`):**
- [ ] **Computed `GET /v1/inbox` (Postgres 18):**
  - Returns `{ items: [] }` when nothing needs attention (incl. `idle`/`working`/`done`/`error`, manually paused schedules with `failuresInARow < 3`, healthy projects).
  - Returns landed inbox kinds sorted strictly by urgency rank then `since DESC, id ASC`, populates `workspaceKind`, sanitizes `detail` (`<= 120` chars, first non-empty line for `prompt`, `\p{Cc}` stripped), never leaks tokens, and removes items immediately once resolved. Served on `:8081` only (`404` on `:8080`/`:8082`).
- [ ] **`ntfy` alerter & transition deduplication (`apps/api`):**
  - Startup validation: unset -> local-log mode; rejects `http:`, `?query`, `#hash`, trailing `/`, `///`, whitespace/backslashes, credentials in URL, non-ASCII/whitespace token, or token without URL, with zero URL/token text echoed in thrown errors.
  - Sends exact headers/body (`redirect: 'error'`, 5 s timeout), cancels non-2xx response bodies, never includes content in payload, never logs topic path/token even when `fetch` throws an error embedding `SOFA_NTFY_URL` in `message`/`cause`, enforces the `32` in-flight cap (dropping with warning), resolves `drain()` immediately when idle and aborts hung requests at deadline.
  - `recordReport` fires `onWorkspaceWaiting` once on `running` (`!= waiting -> waiting`) and `starting -> running` (`ready: true, agentState: 'waiting'`), stays silent on `waiting("Q1") -> waiting("Q2")`, `starting` with `ready: false`, and repeated heartbeats, and re-alerts after `waiting -> working -> waiting`.
- [ ] **CLI (`apps/cli`):** `sofa inbox` prints `"Inbox is empty."` when empty, formats all 7 kinds with `stripControls`, `60`-char `DETAIL`, NTP-skew-safe `SINCE`, `sofa retry` for failed `task`/`desk` vs `sofa rm` for failed `job`/`triage`, `sofa rules resume <id>`, and `--json`.

**`nat-e/klabs` & live end-to-end verification:**
- [ ] `klabs` `checks.yml` passes, `Secret/sofa-ntfy` mounts only on `sofa-api`, and `sofa-api` stays Ready with and without `Secret/sofa-ntfy`.
- [ ] Triggering a `waiting` Pi question, killing a workspace pod, and failing a prepared copy each appear in `sofa inbox`, send a single name-only `ntfy` push notification to Nathan's phone (zero content), and vanish from `sofa inbox` once resolved.

**High-risk areas (human diff check required):** `alerts.ts` privacy guarantee (no content fields, no raw `Error`/URL/token in logs, `redirect: 'error'`), `recordReport` `FOR NO KEY UPDATE` waiting-transition deduplication, and `SopsSecret` `sofa-ntfy.yaml` placement (`Namespace/sofa` only).
