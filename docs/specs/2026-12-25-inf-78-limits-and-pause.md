# Limit and pause automatic work

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-78](https://linear.app/kotor/issue/INF-78/limit-and-pause-automatic-work)

## Goal & Outcome

Complete Sofa's safety limits so automatic work can never fill the server, run forever, or wake a workspace in a loop—and so Nathan can pause or resume a single project or all of Sofa in one command without editing YAML. Existing limits already cap concurrent `large` workspaces (`4`), `job` runtime (`2 hours`), and consecutive schedule/rule failures (`3`); INF-78 adds the global settings and project pause/resume APIs and CLI commands, the 5-consecutive-event-wake limit with phone alert, and the 2-hour timeout for `triage` workspaces.

## Scope & Non-Goals

- **Already enforced in prior specs:**
  - `Settings.maxLargeWorkspaces` (`default 4`) enforced in `fillSlots()` (INF-57) and shared with prepared copies (INF-66).
  - `2 hours` for `kind === 'job'` pods via `activeDeadlineSeconds: 7200` and reconciler timeout (INF-73).
  - `3 failures in a row` auto-pausing `Schedule` (INF-73) and `EventRule` (phased in INF-75).
  - `Settings.paused` and `Project.paused` gating new workspaces, retries, wakes, asleep/sleeping messages, prepares, scheduled runs, and event triages.
- **In scope (`nat-e/sofa`):**
  - **Prisma 8 schema & migration (`apps/api/src/prisma/contract.prisma`):** add `CHECK ("maxLargeWorkspaces" >= 1)` on `Settings`, plus `autoWakesInARow` (`Int @default(0)`, `CHECK >= 0`) and `autoWakeLimitedAt` (`DateTime?`) on `Workspace`.
  - **Shared contract (`packages/contract`):** additive `settings.ts` (`SettingsSchema`, `UpdateSettingsRequestSchema`, reused by `apps/api/src/settings-store.ts`), `MAX_AUTO_WAKES_IN_A_ROW = 5` in `limits.ts`, additive `autoWakesInARow` / `autoWakeLimitedAt` on `WorkspaceSchema`, and additive `userActivity` on `WorkspaceReportSchema`. `MIN_CLI_VERSION` stays `'0.2.0'`. (`workspace_wake_limit` stays alert-only per approved `INF-77`, matching `docs/spec.md`.)
  - **Control plane (`apps/api`):**
    - Private `:8081` endpoints: `GET /v1/settings`, `PATCH /v1/settings`, `POST /v1/projects/:name/pause`, and `POST /v1/projects/:name/resume`—triggering `workspaces.requestSchedule()` on unpause, resume, raised `maxLargeWorkspaces`, or non-paused `PUT /v1/projects/:name`, and moving `Settings` read inside `fillSlots()`'s locked transaction.
    - 5-event-wake limit in `workspace-store.ts` & `workspace-manager.ts`: `source: 'user' | 'event'` (default `'user'`) on `sendMessage` (storing messages while keeping the workspace `asleep` at `autoWakesInARow >= 5`, returning `wakeState: null` so `WorkspaceManager` skips scheduling when wake-limited, firing `OnWorkspaceWakeLimit` once per streak wired to `alerter.notify` in `main.ts`), and resetting the streak on any user interaction (`wake`, `sendMessage` with `source: 'user'`, `GET /connect`, `retry`, `sleepWorkspace` strictly on `running -> sleeping`, or `POST /internal/report` with `userActivity: true`).
    - Generalizing INF-73's `kind === 'job'` guard to `isAutonomousKind(kind)` (`kind === 'job' || kind === 'triage'`) across **all** of `buildPod()` (`restartPolicy: 'Never'`, `activeDeadlineSeconds: 7200`, native sidecar `initContainers`, omitting SSH), the refusals of sleep, messages, connect, sync and retry, reconciler `pod.createdAt` & `DeadlineExceeded` (shared `autonomousTimeoutMessage(kind)`), and idle-sleep exemption.
  - **Pod runtime (`packages/pod`):** baseline `lastSeenInputSec` on the first non-null `readActivitySec()` reading with `hasInput = false`, and emit `userActivity: true` on `POST /internal/report` strictly on a later `currentSec > lastSeenInputSec` advance (never from initial tmux creation epoch or Pi `hasActiveTab`).
  - **CLI (`apps/cli`):** clean verb pair `sofa pause [project] [--json]` and `sofa resume [project] [--json]`, `sofa settings [--max-large <n>] [--json]` (matching `formatStatus`'s `Paused: yes|no` layout), and `statusCache.patch(apiUrl, settings)` (called on pause, resume, and both read/write `sofa settings`).
- **Out of scope:**
  - `nat-e/klabs` manifests, RBAC, NetworkPolicy, or Terraform changes.
  - Stopping already-running workspaces when Sofa or a project is paused, or when `maxLargeWorkspaces` is lowered.
  - Adding `workspace_wake_limit` to `GET /v1/inbox` (remains alert-only per approved `INF-77` and `docs/spec.md`).

## Architecture & Boundaries

```mermaid
flowchart LR
  CLI["sofa CLI\npause · resume · settings"] -->|"Tailscale HTTPS"| PRIV["apps/api (:8081)\n/v1/settings\n/v1/projects/:name/{pause,resume}"]
  EVT["Event router (INF-75)\nsendMessage(source: 'event')"] --> WMGR

  subgraph cp ["apps/api (Node 26)"]
    PRIV --> WMGR["WorkspaceManager\nupdateSettings · setProjectPaused · sendMessage · wake · connect\nrequestSchedule on unpause / limit raise"]
    PRIV -->|"reads"| SSTORE
    WMGR --> SSTORE["settings-store.ts\ngetOrCreate · updateSettings"]
    WMGR --> PSTORE["project-store.ts\nsetProjectPaused"]
    WMGR --> WSTORE["workspace-store.ts\nautoWakesInARow · OnWorkspaceWakeLimit"]
    INT["internal-app.ts (:8082)\nPOST /internal/report"] -->|"userActivity: true resets streak"| WSTORE
    REC["Reconciler\n2h timeout for job & triage"] --> WSTORE
    WSTORE -->|"once per streak"| ALERTS["Alerter (INF-77)\nntfy push"]
  end

  POD["sofa-agent (pod)\nbaselined tmux session_activity -> userActivity"] -->|"POST :8082/internal/report"| INT
  SSTORE & PSTORE & WSTORE --> PG[("Postgres 18\nSettings · Project · Workspace · Message")]
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `packages/contract` (`settings.ts`, `limits.ts`, `workspace.ts`) | `Settings` & `UpdateSettingsRequest` schemas, `MAX_AUTO_WAKES_IN_A_ROW`, additive `userActivity` / `autoWakesInARow` / `autoWakeLimitedAt` | Import Node/HTTP/Prisma; break `MIN_CLI_VERSION = '0.2.0'` |
| `apps/api/src/settings-store.ts` & `private-app.ts` | Reusing `@sofa/contract`'s `Settings`, atomic `FOR UPDATE` `updateSettings()`, `GET/PATCH /v1/settings` | Duplicate `Settings` type; kill active workspaces when paused or lowered |
| `apps/api/src/project-store.ts` & `project-routes.ts` | Atomic `FOR UPDATE` `setProjectPaused()`, idempotent `POST /v1/projects/:name/{pause,resume}` | Mutate repos, services, previews, or prepare metadata on pause/resume |
| `apps/api/src/workspace-store.ts` & `workspace-manager.ts` | `MessageSource` (`'user' \| 'event'`) on `sendMessage`, 5-wake check, `OnWorkspaceWakeLimit`, `requestSchedule()` on unpause, raised `maxLargeWorkspaces`, resume & non-paused `PUT`, user-interaction streak reset, `Settings` read inside `fillSlots()`'s locked tx | Reset `autoWakesInARow` on Pi-only `activity: true`, on `sleepIfIdle`, or on idempotent `POST /sleep` for already-`asleep`/`sleeping` workspaces; drop messages when wake-limited |
| `apps/api/src/workspace-manifests.ts` & `reconciler.ts` | `isAutonomousKind(kind)` across all of `buildPod()` (`restartPolicy: 'Never'`, `activeDeadlineSeconds: 7200`, native sidecars, no SSH), shared `autonomousTimeoutMessage(kind)`, idle-sleep exemption | Leave `triage` services as regular containers under `restartPolicy: 'Never'` |
| `packages/pod/src/agent.ts` | Baselining `lastSeenInputSec` on first non-null `readActivitySec()` (`hasInput = false`), emitting `userActivity: true` strictly on later advances | Emit `userActivity: true` from initial tmux session creation epoch or `hasActiveTab` |
| `apps/cli` (`cli.ts`, `api.ts`, `cache.ts`) | `sofa pause`, `sofa resume`, `sofa settings`, `statusCache.patch()` | Duplicate pause flags (`--off`/`--resume`) or talk to Postgres/K8s |

## Data Model & Interfaces

### 1. Prisma 8 Contract (`apps/api/src/prisma/contract.prisma`)

Migration `add_limits_and_auto_wake_tracking` adds:
- `@@check(expression: sql\`"maxLargeWorkspaces" >= 1\`, name: "settings_max_large_positive")` on `Settings`.
- `autoWakesInARow Int @default(0)` + `autoWakeLimitedAt DateTime?` + `@@check(expression: sql\`"autoWakesInARow" >= 0\`, name: "workspace_auto_wakes_non_negative")` on `Workspace`.

### 2. Shared Contract (`packages/contract`)

Strictly additive (`MIN_CLI_VERSION = '0.2.0'`):
- `MAX_AUTO_WAKES_IN_A_ROW = 5` in `packages/contract/src/limits.ts`.
- `SettingsSchema` (`{ paused: z.boolean(), maxLargeWorkspaces: z.number().int().positive() }`) and `UpdateSettingsRequestSchema` (`z.strictObject({ paused: z.boolean().optional(), maxLargeWorkspaces: z.int32().min(1).optional() })` requiring at least one field) in `packages/contract/src/settings.ts` (re-exported from `index.ts`, replacing local `Settings` in `apps/api/src/settings-store.ts`).
- Additive fields: `WorkspaceSchema` gains `autoWakesInARow` (`default(0)`) and `autoWakeLimitedAt` (`nullable().default(null)`); `WorkspaceReportSchema` gains `userActivity: z.boolean().optional()`.

### 3. Private & Internal Control Plane API (`apps/api`)

**Private listener (`:8081`, behind `requireSupportedCli`; `404` on `:8080` and `:8082`):**

| Method & Path | Request | Success | Error codes |
| --- | --- | --- | --- |
| `GET /v1/settings` | — | `200` `Settings` | `426`, `503` |
| `PATCH /v1/settings` | `UpdateSettingsRequest` | `200` `Settings` | `400 VALIDATION_ERROR`, `426`, `503` |
| `POST /v1/projects/:name/pause` | — | `200` `Project` (idempotent) | `404 NOT_FOUND`, `426`, `503` |
| `POST /v1/projects/:name/resume` | — | `200` `Project` (idempotent) | `404 NOT_FOUND`, `426`, `503` |

- **`updateSettings(database, patch)`:** ensures singleton `id = 1`, locks `FOR UPDATE`, applies defined fields, returns `{ previous, current }`; post-commit, `WorkspaceManager.updateSettings(changes)` calls `requestSchedule()` when unpaused or when `!current.paused && current.maxLargeWorkspaces > previous.maxLargeWorkspaces`.
- **`fillSlots()`:** reads `Settings` **inside** its `pg_advisory_xact_lock` transaction (closing the read race with `PATCH /v1/settings`).
- **`setProjectPaused(database, name, paused)`:** validates `name` with `ProjectNameSchema` (`null` -> `404`), locks `Project FOR UPDATE`, updates `paused` if changed, reloads via `readProject(tx, name)`. `WorkspaceManager.setProjectPaused(name, paused)` calls `requestSchedule()` when a pause ended, and `WorkspaceManager.replaceProject()` does so on `PUT /:name` when `!project.paused` (no `onProjectUnblocked` callback: the routes delegate to the `WorkspaceManager`).
- **Event wake-limit enforcement (`sendMessage` & user streak resets):**
  - `sendMessage(idOrName, text, { source?: 'user' | 'event' })` (private HTTP `POST /messages` always passes `source: 'user'`; INF-75 event router passes `source: 'event'`).
  - Inside `createMessage`'s `FOR UPDATE` transaction:
    - Always checks `!settings.paused` / `!project.paused` when `asleep`/`sleeping` and always inserts the `Message` (`deliveredAt: null`).
    - When `source === 'event'` and `state IN ('asleep', 'sleeping')`:
      - If `state === 'sleeping' && wakeRequested`: returns `{ disposition: 'already_waking' }` (no increment, no `updatedAt` bump).
      - If `autoWakesInARow >= MAX_AUTO_WAKES_IN_A_ROW`: does **not** queue or set `wakeRequested`; if `autoWakeLimitedAt === null`, sets `autoWakeLimitedAt = now()` and returns `{ disposition: 'wake_limited', alertEvent }` so `WorkspaceManager` skips `requestSchedule()`/`onSleepActivity()` and invokes `onWorkspaceWakeLimit(alertEvent)` **once** post-commit (wired to `alerter.notify({ kind: 'workspace_wake_limit', workspaceName, projectName })`). Subsequent events while `autoWakeLimitedAt !== null` store the message and return `{ disposition: 'wake_limited', alertEvent: null }` (zero repeat alerts).
      - Else (`autoWakesInARow < MAX_AUTO_WAKES_IN_A_ROW`): increments `autoWakesInARow + 1`, wakes (`asleep -> queued` or `sleeping` `wakeRequested = true`), and returns `{ disposition: 'woken' }`.
    - When `source === 'event'` and `state IN ('queued', 'starting', 'running')`: stores message, leaves `autoWakesInARow` unchanged.
  - **Resetting the streak (`autoWakesInARow = 0, autoWakeLimitedAt = null`):**
    - `wakeWorkspace` (`POST /wake`), `sendMessage(..., { source: 'user' })`, `WorkspaceManager.connect()` (when running pod reachable and streak > 0), `retryWorkspace()`, `sleepWorkspace()` **strictly on `running -> sleeping`** (never on idempotent `POST /sleep` when already `asleep`/`sleeping`!), and `recordReport()` **only when `report.userActivity === true`** (which also counts as `isActive = true` refreshing `lastActiveAt`!).
    - `sleepIfIdle()` and `completeSleepingWorkspace()` preserve `autoWakesInARow` and `autoWakeLimitedAt`; `archiveWorkspace()` clears `autoWakeLimitedAt = null`.

### 4. 2-Hour Autonomous Cap & Pod `userActivity`

- **`isAutonomousKind(kind)` (`kind === 'job' || kind === 'triage'`):**
  - Replaces INF-73's `kind === 'job'` guard across **all** of `buildPod()` (`restartPolicy: 'Never'`, `activeDeadlineSeconds: Math.ceil(timeoutMs / 1000)`, native sidecar `initContainers`, omitting `SOFA_GATEWAY_SSH_PUBLIC_KEY` and SSH port `2222`), and in the refusals of `sleep`, `messages`, `connect`, `sync` and `retry` (`a scheduled job` or `a triage`). `jobResult` and the expiry of failed jobs stay specific to jobs.
  - Lives in `packages/contract/src/workspace.ts`, as the CLI's inbox needs it too.
  - Reconciler uses shared `autonomousTimeoutMessage(kind, timeoutMs)` (`'Job timed out after 2 hours'` / `'Triage timed out after 2 hours'`) for both `DeadlineExceeded` and `pod.createdAt` > `timeoutMs`, routes through `markWorkspaceFailed()` (phased wiring for `INF-75`'s `EventRule.failuresInARow` once landed), deletes Pod with `{ uid }`, and exempts both `job` and `triage` from INF-65 idle sleep.
- **Pod `userActivity` (`packages/pod/src/agent.ts`):**
  - On `ready` (or first non-null `readActivitySec()` reading), baseline `lastSeenInputSec = currentSec` with `hasInput = false` (so initial tmux session creation epoch never sends a false `userActivity: true` on unattended event wakes!).
  - Emit `userActivity: true` on `POST /internal/report` strictly when a subsequent poll observes `currentSec > lastSeenInputSec` (advancing `lastSeenInputSec` only after `sendReport` succeeds).

### 5. CLI (`apps/cli`)

- Add `statusCache.patch(apiUrl, settings)` in `apps/cli/src/cache.ts` (updates cached `paused` and `maxLargeWorkspaces` in place if `status.json` exists, leaving `fetchedAt` intact).

| Command | Behavior |
| --- | --- |
| `sofa pause [project] [--json]` | No `<project>`: `PATCH /v1/settings` `{ paused: true }`, `statusCache.patch()`, prints `"Paused Sofa"` (or JSON). With `<project>`: `POST /v1/projects/:name/pause` (`.`/`..` guard), prints `"Paused project <name>"` (or JSON). |
| `sofa resume [project] [--json]` | No `<project>`: `PATCH /v1/settings` `{ paused: false }`, `statusCache.patch()`, prints `"Resumed Sofa"` (or JSON). With `<project>`: `POST /v1/projects/:name/resume`, prints `"Resumed project <name>"` (or JSON). |
| `sofa settings [--max-large <n>] [--json]` | No `--max-large`: `GET /v1/settings`, calls `statusCache.patch()`, prints `Paused:               yes\|no` and `Max large workspaces: <n>` (matching `formatStatus`), or JSON. With `--max-large <n>`: checks `/^\d+$/` + `UpdateSettingsRequestSchema`, calls `PATCH /v1/settings`, `statusCache.patch()`, prints updated settings or JSON. |

## Key Decisions & Assumed Defaults

**Decisions:**
- **Baseline `lastSeenInputSec` on first non-null `readActivitySec()` + separate `userActivity` boolean:** Prevents both initial tmux session creation epoch and Pi-only `activity: true` from resetting `autoWakesInARow` on unattended event wakes.
- **Keep `workspace_wake_limit` alert-only:** Matches approved `INF-77` and `docs/spec.md` with zero inbox-rank drift.
- **Clean verb pair `sofa pause [project]` + `sofa resume [project]` (no `--off`/`--resume` flags):** Matches `sleep`/`wake` and `schedules pause`/`resume` with zero flag redundancy.
- **Generalize `isAutonomousKind` across all of `buildPod()`:** Ensures `triage` pods use native sidecar `initContainers` under `restartPolicy: 'Never'` and omit SSH, matching `job` pods cleanly.
- **Keep `source: 'user' | 'event'` on `sendMessage` only, and reset streak in `sleepWorkspace()` strictly on `running -> sleeping`:** Matches `docs/spec.md` (events always store a message) and prevents idempotent `POST /sleep` from clearing `autoWakeLimitedAt` or bumping `updatedAt` during `sleeping`.

**Assumed defaults:**
- **Wake-limit threshold:** `MAX_AUTO_WAKES_IN_A_ROW = 5`; `SOFA_JOB_TIMEOUT_MS = 7_200_000` (2 h) shared across `job` and `triage`.
- **Pause and lowering `maxLargeWorkspaces` are non-destructive** (running workspaces continue; queued/new/woken work respects the new settings).

## Acceptance Criteria (Test Gate)

**Automated checks & Vitest + Postgres 18 tests (`nat-e/sofa`, `pnpm check` & `pnpm test`):**
- [ ] **Migration & schema:** `prisma db migrate --no-advance-ref` and `prisma db verify` pass on Postgres 18; SQL tests verify `CHECK ("maxLargeWorkspaces" >= 1)` and `CHECK ("autoWakesInARow" >= 0)`.
- [ ] **Settings & project pause/resume API (Postgres 18):** `GET/PATCH /v1/settings` and `POST /v1/projects/:name/{pause,resume}` validate inputs, remain idempotent, trigger `workspace.schedule` on unpause / resume / raised `maxLargeWorkspaces` / non-paused `PUT`, read `Settings` inside `fillSlots()`'s locked tx, leave running workspaces untouched, and return `404` on `:8080`/`:8082`.
- [ ] **5-event wake limit & streak reset (Postgres 18 + `packages/pod`):**
  - Event-sourced `sendMessage` increments `autoWakesInARow` `1..5` across sleep cycles; events while active or `sleeping && wakeRequested` don't increment it; 6th event while `asleep`/`sleeping` stores `Message`, keeps workspace asleep (skipping `requestSchedule`/`onSleepActivity`), sets `autoWakeLimitedAt`, and fires `OnWorkspaceWakeLimit` once; 7th event stores `Message` without re-alerting.
  - `POST /internal/report` with `{ agentState: 'working', activity: true }` does NOT reset streak; `{ userActivity: true }` (also refreshing `lastActiveAt`), manual `wake`, manual `sendMessage`, `connect`, `retry`, and `sleep` (on `running -> sleeping` ONLY — NOT idempotent `POST /sleep` on `asleep`/`sleeping`!) reset `autoWakesInARow = 0` and `autoWakeLimitedAt = null`, delivering stored messages FIFO on wake.
  - `sofa-agent` unit test proves initial non-null `readActivitySec()` after boot (`T0 > 0`) baselines `lastSeenInputSec` with `userActivity` omitted, and only a later `currentSec > lastSeenInputSec` emits `userActivity: true`.
- [ ] **2-hour autonomous timeout:** `buildPod()` emits `restartPolicy: 'Never'`, `activeDeadlineSeconds: 7200`, native sidecars, and no SSH for both `job` and `triage`; `Reconciler` times out both with `autonomousTimeoutMessage(kind)` and exempts both from idle sleep.
- [ ] **CLI (`apps/cli`):** unit tests cover `sofa pause`, `sofa resume`, `sofa settings` (read & `--max-large` incl. invalid/overflow, matching `formatStatus`, updating `statusCache.patch()`).

**Live Safety Test Gate verification on `klabs-kflix-2770800`:**
- [ ] **Capacity & pause:** 5th `large` workspace waits; `sofa pause` blocks new workspaces/wakes/schedules (`409 SOFA_PAUSED`) while running workspaces continue; `sofa resume` starts queued work; `sofa pause <project>` isolates that project.
- [ ] **2-hour cap & 5-event wake limit:** `triage` pod runs with `activeDeadlineSeconds: 7200`; 5 event-triggered wakes succeed, 6th keeps workspace asleep, sends one name-only `ntfy` push, and delivers all stored messages on `sofa attach`.

**High-risk areas (human diff check required):** `workspace-store.ts` `FOR UPDATE` wake/message transactions and streak resets (never resetting on Pi-only `activity: true` or initial tmux epoch), `fillSlots()` locked `Settings` read, `sleepWorkspace()` `running -> sleeping`-only reset, and `buildPod` `isAutonomousKind` native sidecars & `activeDeadlineSeconds`.
