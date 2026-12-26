# Run scheduled jobs

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-73](https://linear.app/kotor/issue/INF-73/run-scheduled-jobs)

## Goal & Outcome

Projects can run recurring autonomous jobs on cron schedules in their own time zone—such as checking Radarr and Sonarr for stuck downloads every morning—managed from `sofa schedules` or from a project desk's private tools (INF-72). Each scheduled run executes in its own non-restarting `job` workspace pod (on its own branch if the project has a repo), deletes its pod and volume automatically on success, and on failure keeps its volume and logs for 7 days while counting consecutive failures—auto-pausing the schedule and alerting after 3 failures in a row.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Prisma 8 schema & migration (`apps/api/src/prisma/contract.prisma`):** add the `Schedule` table (`onDelete: Cascade` from `Project`) plus optional `Workspace.scheduleId` (`onDelete: SetNull`) and `Workspace.endedAt` (for 7-day failed-job retention).
  - **Shared contract (`packages/contract`):** additive `schedule.ts` (strict numeric 5-field cron validator, IANA time zone check, CRUD & list Zod 4 schemas), additive `kind` (default `'task'`) on `BootConfigSchema`, additive `jobResult` on `WorkspaceReportSchema`, and additive `scheduleId`/`endedAt` (default `null`) on `WorkspaceSchema`. `MIN_CLI_VERSION` stays `'0.2.0'`.
  - **Control plane (`apps/api`):**
    - Shared `PgBoss` instance owned by `main.ts` and injected into both `WorkspaceManager` and `ScheduleManager` (linear startup, zero callback cycles).
    - `schedule-store.ts` and `schedule-manager.ts`: Schedule CRUD (with optional `projectId` scope for INF-72 desk tools), pause/resume, manual trigger, advisory-locked `pg-boss` (`12.43.0`) cron synchronization on `schedule.trigger` (`key: schedule.id`, paginated `getSchedules` with `after`), `boss.previewSchedule()` validation -> `400 VALIDATION_ERROR`, atomic single-overlap spawning (`FOR UPDATE` on `Schedule`, 21-char name prefix + 8-hex suffix retrying on `23505`), consecutive failure counting (`failuresInARow`, auto-pause at `3`), and `OnSchedulePaused`.
    - `project-store.ts` & `project-routes.ts`: `deleteProject` returns cascaded `Schedule` IDs under `Project FOR UPDATE` so `ScheduleManager` unschedules them immediately.
    - Private `:8081` `/v1/schedules` routes (`GET`, `POST`, `GET /:id`, `PUT /:id`, `DELETE /:id` returning `200 Schedule`, `POST /:id/{pause,resume,run}`) and rejecting `kind === 'job'` on interactive endpoints (`POST /sleep`, `POST /messages`, `GET /connect`, `POST /sync`, and `POST /retry` — use `sofa schedules run` for a fresh run).
    - `workspace-manifests.ts` (`buildPod`): for `kind === 'job'`, set `restartPolicy: 'Never'`, `activeDeadlineSeconds: Math.ceil(jobTimeoutMs / 1000)` (`7200`), omit `SOFA_GATEWAY_SSH_PUBLIC_KEY` and SSH port, and run `project.services[]` as Kubernetes 1.35 native sidecar `initContainers` (`restartPolicy: 'Always'`, matching INF-66) so a job container NEVER re-runs on crash or exit!
    - Internal `:8082` `POST /internal/report` handling `jobResult` via `FOR UPDATE` by `{id, tokenHash}` (never failing on stale pre-tx `version` from an in-flight `{ready: true}` heartbeat!).
    - Reconciler (`apps/api/src/reconciler.ts`, updating `WorkspaceSnapshot` + `listWorkspaceVersions` with `kind` and `endedAt`): 2-hour `job` timeout (`pod.createdAt` + mapping `Failed`/`DeadlineExceeded` to `'Job timed out after 2 hours'`), 7-day failed-job auto-archiving (bumping `version + 1` while keeping `endedAt`) & PVC reap, and exempting `kind: 'job'` from INF-65's 30-minute idle sleep.
  - **Pod runtime (`packages/pod`):** non-interactive `job` runner in `boot.ts` / `bin/boot.ts` (opens `job.log` before repo checkout, holds persistent `AgentConnection` `{state: 'working'}`, runs `setupCommand` via `bash -lc 'exec bash "$1"' setup <setupPath>`, spawns `setupCommand`/`pi --print` with `detached: true` + `-child.pid` signal forwarding, serializes `job-result` behind any in-flight `sendReport` in `sofa-agent`, fails fast on non-`401` `4xx`, disarms `agent.once('exit')` on clean stop).
  - **CLI (`apps/cli`):** `sofa schedules [list|new|edit|pause|resume|rm|run]` + rejecting `job` cleanly in `unattachableReason`.
- **Out of scope:**
  - Outpost private MCP `schedule_*` tool wiring (INF-72; calls `ScheduleManager` with `projectId` scope directly).
  - `ntfy` push notifications and `sofa inbox` CLI (Phase 4 INF-77).
  - Event-triggered `triage` workspaces (Phase 4 INF-75).
  - `sofa logs` command (in v1, preserved failed-job PVCs hold `job.log` + Pi session JSONL on `/var/mnt/sofa-workspaces/pvc-*`, inspectable via host/debug pod).
  - `nat-e/klabs` manifests, RBAC, NetworkPolicy, or `images/workspace/Dockerfile` changes.

## Architecture & Boundaries

```mermaid
flowchart LR
  CLI["sofa CLI\nsofa schedules ..."] -->|"Tailscale HTTPS"| ROUTES["schedule-routes.ts\n(:8081 /v1/schedules/*)"]
  MCP["Phase 3 Outpost MCP\n(INF-72 schedule_*)"] -.->|"projectId-scoped"| SMGR

  subgraph cp ["apps/api (Node 26 — PgBoss owned by main.ts)"]
    BOSS["PgBoss (shared)"]
    ROUTES --> SMGR["ScheduleManager\nCRUD · sync · trigger · runNow"]
    SMGR --> SSTORE["schedule-store.ts\nFOR UPDATE overlap & failure rules"]
    SMGR --> BOSS
    SMGR -->|"onWorkspaceQueued"| WMGR["WorkspaceManager"]
    WMGR --> BOSS
    INT["internal-app.ts (:8082)\nPOST /internal/report"] --> WMGR
    REC["Reconciler (30s loop)\n2h timeout · 7d cleanup"] --> WSTORE["workspace-store.ts\nmarkWorkspaceFailed()"]
    WMGR --> WSTORE
    WSTORE --> SSTORE
  end

  PG[("Postgres 18\nSchedule · Workspace · pgboss")]
  K8S["K8s API\nns: sofa-workspaces"]

  subgraph pod ["Pod ws-<id> (kind: job, restartPolicy: Never, activeDeadlineSeconds: 7200)"]
    SVC["service sidecars\n(initContainers, Always)"]
    BOOT["boot.ts (job mode, no tmux/sshd)\njob.log -> repos -> bash -lc setup -> pi --print"]
    AGENT["sofa-agent\nserialized jobResult report"]
    PVC[("PVC ws-<id>\ndeleted on success;\nkept 7d on failure")]
  end

  SSTORE & WSTORE --> PG
  WMGR & REC --> K8S
  K8S -.-> pod
  pod --> PVC
  BOOT <-->|"Unix sock"| AGENT
  AGENT -->|"POST :8082/internal/report"| INT
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `packages/contract` (`schedule.ts`, `workspace.ts`, `boot-config.ts`) | Pure 5-field cron & IANA time zone validation, schedule & `JobResult` Zod schemas | Import Node, Prisma, HTTP, or `pg-boss`; break older CLIs |
| `apps/api/src/main.ts` | Owning shared `PgBoss` instance and linear startup (`boss.start()` -> `workspaces.start()` -> `schedules.start()` -> ready -> `reconciler.start()`) | Create circular wiring between `WorkspaceManager` and `ScheduleManager` |
| `apps/api/src/schedule-store.ts` & `schedule-manager.ts` | Schedule queries (with optional `projectId` scope), `FOR UPDATE` single-overlap spawn, transactional `recordScheduleFailureTx` (auto-pause at 3) & `resetScheduleFailuresTx`, advisory-locked `pg-boss` sync | Hold DB locks across K8s calls; call `boss.schedule()` for paused schedules |
| `apps/api/src/project-store.ts` & `project-routes.ts` | Returning cascaded `Schedule` IDs under `Project FOR UPDATE` on `DELETE /v1/projects/:name` so `ScheduleManager` unschedules them | Leave orphaned `pg-boss` schedules after project deletion |
| `apps/api/src/workspace-store.ts`, `workspace-manager.ts`, `workspace-manifests.ts` | `markWorkspaceFailed` (with `markWorkspaceFailedTx` shared by `failJob`), `completeJob`, `buildPod` `job` mode (`restartPolicy: Never`, `activeDeadlineSeconds: 7200`, native sidecars, no SSH), rejecting `job` on `/sleep`, `/messages`, `/connect`, `/sync`, `/retry` | Let `job` pods restart after exit; let stale pre-tx `version` drop `jobResult` |
| `apps/api/src/reconciler.ts` | 2-hour `job` timeout (`pod.createdAt` & `DeadlineExceeded`), 7-day failed-job auto-archive (`version + 1`, keeping `endedAt`) & PVC reap, exempting `job` from INF-65 idle sleep | Sleep a running job or delete a failed job's PVC before 7 days |
| `packages/pod` (`boot.ts`, `bin/boot.ts`, `agent.ts`, `protocol.ts`) | Non-interactive `job` boot (`job.log` opened first, persistent `working` `AgentConnection`, `bash -lc` setup, `pi --print`, `detached: true` + `-pid` `SIGTERM`), serialized `jobResult` reporting | Interpolate prompts/commands into shell strings; abort `job-result` on 15 s socket timeout or hang on non-`401` `4xx` |
| `apps/cli` (`schedules.ts`, `cli.ts`, `api.ts`, `attach.ts`) | `sofa schedules [list\|new\|edit\|pause\|resume\|rm\|run]` and rejecting `job` in `unattachableReason` | Talk to Kubernetes or `pg-boss` directly |

## Data Model & Interfaces

### 1. Prisma 8 Contract (`apps/api/src/prisma/contract.prisma`)

Migration `add_schedules` adds `Schedule` (`onDelete: Cascade` from `Project`, `@@unique([projectId, name])`, `@@check(expression: sql`"failuresInARow" >= 0`, name: "schedule_failures_non_negative")`), plus `scheduleId Uuid?` (`onDelete: SetNull`) and `endedAt DateTime?` on `Workspace` (and `@@index([scheduleId, state])`).

### 2. Shared Contract (`packages/contract`)

Strictly additive (`MIN_CLI_VERSION = '0.2.0'`):
- `ScheduleIdSchema = z.uuid()`, `ScheduleNameSchema` (`/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/`).
- `CronExpressionSchema`: strict numeric 5-field cron (`min 0-59`, `hour 0-23`, `dom 1-31`, `month 1-12`, `dow 0-7`, supporting `*`, `*/n`, `a-b`, `a-b/n`, and `,`-lists; normalized to single spaces; rejects 6-field, `@reboot`, names/`L`/`?`, and impossible calendar dates like Feb 30/31 while accepting Feb 29 and standard DOM+DOW OR expressions — validated further by `boss.previewSchedule()` on write).
- `TimeZoneSchema`: non-empty `<= 64` chars validated via `Intl.DateTimeFormat`.
- `CreateScheduleRequestSchema`, `UpdateScheduleRequestSchema` (partial, at least one field), `ScheduleSchema`, `ScheduleListResponseSchema`.
- Additive fields: `WorkspaceSchema` gains `scheduleId: z.string().nullable().default(null)` and `endedAt: z.iso.datetime().nullable().default(null)`; `BootConfigSchema` gains `kind: WorkspaceKindSchema.default('task')`; `WorkspaceReportSchema` gains optional `jobResult` (`{ status: 'succeeded' } | { status: 'failed', reason: TextSchema.trim().min(1).max(500) }`).

### 3. Control Plane API, `pg-boss` Sync & Failure Accounting (`apps/api`)

**Private listener (`:8081`, under `/v1/schedules`, behind `requireSupportedCli`):**  
`ApiErrorCode` adds `'SCHEDULE_ALREADY_EXISTS'`, `'SCHEDULE_ALREADY_RUNNING'`, `'WORKSPACE_NOT_SYNCABLE'`, and `'WORKSPACE_NOT_ATTACHABLE'` (or reuses `'WORKSPACE_NOT_FAILED'`/`'WORKSPACE_NOT_SLEEPABLE'`/`'WORKSPACE_NOT_MESSAGEABLE'`/`'WORKSPACE_NOT_RUNNING'`). Invalid UUID `:id` returns `404 NOT_FOUND` (before hitting Postgres, avoiding `22P02` `500`).

| Method & Path | Request | Success | Error codes |
| --- | --- | --- | --- |
| `GET /v1/schedules` | optional `?project=<name>` (unknown project -> `200 { schedules: [] }`) | `200` `ScheduleListResponse` (`project ASC, name ASC`) | `400 VALIDATION_ERROR` |
| `POST /v1/schedules` | `CreateScheduleRequest` | `201` `Schedule` + `Location` | `400 VALIDATION_ERROR`, `404 NOT_FOUND`, `409 SCHEDULE_ALREADY_EXISTS` |
| `GET /v1/schedules/:id` | — | `200` `Schedule` | `404 NOT_FOUND` |
| `PUT /v1/schedules/:id` | `UpdateScheduleRequest` | `200` `Schedule` | `400 VALIDATION_ERROR`, `404 NOT_FOUND`, `409 SCHEDULE_ALREADY_EXISTS` |
| `DELETE /v1/schedules/:id` | — | `200` `Schedule` (leaves any in-flight `job` running; `scheduleId` becomes `null`) | `404 NOT_FOUND` |
| `POST /v1/schedules/:id/pause` | — | `200` `Schedule` (idempotent) | `404 NOT_FOUND` |
| `POST /v1/schedules/:id/resume` | — | `200` `Schedule` (`paused = false`, `failuresInARow = 0`, idempotent) | `404 NOT_FOUND` |
| `POST /v1/schedules/:id/run` | — | `201` `Workspace` (`kind: 'job'`) + `Location` | `404 NOT_FOUND`, `409 SOFA_PAUSED \| PROJECT_PAUSED \| SCHEDULE_ALREADY_RUNNING` |

**Interactive endpoint guards for `kind === 'job'`:**
- `POST /v1/workspaces/:idOrName/sleep` -> `409 WORKSPACE_NOT_SLEEPABLE`.
- `POST /v1/workspaces/:idOrName/messages` -> `409 WORKSPACE_NOT_MESSAGEABLE`.
- `GET /v1/workspaces/:idOrName/connect` -> `409 WORKSPACE_NOT_RUNNING` (or `WORKSPACE_NOT_ATTACHABLE`).
- `POST /v1/workspaces/:idOrName/sync` -> `409 WORKSPACE_NOT_SYNCABLE`. `sofa sync --all` and the picker of `sofa sync` leave jobs out.
- `POST /v1/workspaces/:idOrName/retry` -> `409 WORKSPACE_NOT_FAILED` (message: `"Scheduled jobs cannot be retried; use sofa schedules run"` — prevents overlap and stale failure-counter mutations).

**`pg-boss` (`12.43.0`) scheduling & advisory-locked sync:**
- Single queue `SCHEDULE_TRIGGER_QUEUE = 'schedule.trigger'` (`policy: 'exclusive'`), keyed by UUID `schedule.id` with `{ key: schedule.id, tz: schedule.timeZone, singletonKey: schedule.id, missed: 'skip' }`.
- `create`/`update` validate `(cron, timeZone)` via `boss.previewSchedule(cron, { tz: timeZone, count: 1 })`, mapping any error to `400 VALIDATION_ERROR`.
- `PUT /v1/schedules/:id` only calls `boss.schedule(...)` when `updated.paused === false` (never re-enabling a paused schedule!).
- Serialize `pg-boss` schedule mutations and `syncSchedules()` (startup + periodic self-heal) under a dedicated Postgres advisory lock (`ADVISORY_LOCKS.syncSchedules`) so a concurrent `pause`/`delete`/`create` can never race `syncSchedules()`. Paginate `boss.getSchedules('schedule.trigger')` using `after` (comparing `entry.cron` and `entry.timezone`). Catch and log post-commit `pg-boss` errors so the next `syncSchedules()` heals cleanly instead of returning `500` after a committed DB write.

**Atomic single-overlap spawning (`spawnScheduledWorkspace`):**
Locks `Schedule` `FOR UPDATE` (missing schedule -> cron skips cleanly; manual returns `404`):
1. Cron skips cleanly if `schedule.paused || project.paused || settings.paused`; manual rejects global/project pause with `409` while allowing one-off runs on a paused schedule (without flipping `schedule.paused`).
2. Checks `Workspace` where `scheduleId = $1 AND state IN ('queued', 'starting', 'running', 'sleeping')`: cron skips cleanly; manual throws `409 SCHEDULE_ALREADY_RUNNING`.
3. Derives a guaranteed `<= 30`-char workspace name: `deriveName(schedule.name)` truncated to `<= 21` chars (stripping trailing `-`, fallback `'job'`) + `-${randomBytes(4).toString('hex')}` (4.3B suffixes, retrying via `SAVEPOINT` on `23505`). Inserts `Workspace` (`kind: 'job'`, `scheduleId`, `prompt`) + `WorkspaceBranch` rows, updates `Schedule.lastRunAt = now()`, commits, and calls `onWorkspaceQueued()`.

**Completion, failure counting, 2h timeout & 7-day retention:**
- **`POST /internal/report` `jobResult`:** rejects `jobResult` on non-`job` workspaces (`400`). For `kind === 'job'`:
  - `completeJob` and `failJob` lock `Workspace` **`FOR UPDATE` by `{id, tokenHash}`** inside the transaction and require `state IN ('starting', 'running')` (never using a stale pre-tx `version`!).
  - `succeeded`: sets `state = 'archived'`, `agentState = 'done'`, `waitingFor = null`, `endedAt = now()`, `tokenHash = null`, `sshHostPublicKey = null`, `version + 1`; resets `Schedule.failuresInARow = 0` (leaving `paused` unchanged on manual run); evicts GitHub creds; deletes Pod + PVC (`deleteSoon`); triggers `requestSchedule()`; returns `200 { ok: true }`.
  - `failed`: calls shared `markWorkspaceFailedTx` inside the same `FOR UPDATE` transaction; evicts GitHub creds; deletes **Pod only** (PVC kept 7 days); triggers `requestSchedule()`; returns `200 { ok: true }`.
- **`markWorkspaceFailed` / `markWorkspaceFailedTx`:** sets `endedAt = now()`, `state = 'failed'`, `failureReason`, `STOPPED_AGENT`, `version + 1`. If `kind === 'job' && scheduleId !== null`, locks `Schedule` `FOR UPDATE` before the `Workspace` (every transaction locks `Project`, then `Schedule`, then `Workspace`, so that spawning, completing, and deleting never deadlock), increments `failuresInARow`, and when `!paused && failuresInARow >= 3` sets `paused = true` and returns `SchedulePausedEvent { scheduleId, scheduleName, projectName, failuresInARow, lastFailureReason, occurredAt }`. After commit invokes `onWorkspaceFailed` and (if newly paused) `onSchedulePaused` (unscheduling in `pg-boss` + `log.error`).
- **Reconciler (`WorkspaceSnapshot` + `listWorkspaceVersions` add `kind` and `endedAt`):**
  - Maps `pod.phase === 'Failed' && pod.reason === 'DeadlineExceeded'` on `job` pods to `'Job timed out after 2 hours'`.
  - Fails `running` `job` pods where `listedAt - pod.createdAt.getTime() > jobTimeoutMs` (`SOFA_JOB_TIMEOUT_MS`, default 2 hours).
  - Auto-archives `failed` `job` workspaces where `endedAt !== null && listedAt - endedAt.getTime() >= 7 days` via CAS (`WHERE id = $1 AND state = 'failed' AND version = $2`, bumping `version + 1` while keeping `endedAt`), letting the same pass's orphan cleanup delete `PVC/ws-<id>` with `{ uid }`.
  - Exempts `kind === 'job'` from INF-65 idle sleep.
  - Manual `DELETE /v1/workspaces/:idOrName` sets `endedAt = COALESCE("endedAt", now())` without touching `Schedule.failuresInARow`.

### 4. Non-Interactive `job` Pod Runtime (`packages/pod`, `workspace-manifests.ts`)

- **`buildPod` (`kind === 'job'`):** sets `restartPolicy: 'Never'`, `activeDeadlineSeconds: Math.ceil(jobTimeoutMs / 1000)` (`7200`), omits `SOFA_GATEWAY_SSH_PUBLIC_KEY` and SSH port `2222`, and runs `project.services[]` as K8s 1.35 native sidecar `initContainers` (`restartPolicy: 'Always'`, matching INF-66) so services stay resilient while `workspace` never re-runs after exit.
- **`boot.ts` & `bin/boot.ts` (`config.kind === 'job'`):**
  1. Starts `sofa-agent`, strips `SOFA_WORKSPACE_TOKEN` and `SOFA_BOOT_CONFIG`, opens `/workspace/home/.local/state/sofa/job.log` (append mode with ISO run header) **before** repo checkout so all errors are captured.
  2. Checks out repos (`pre-push` hook on `branches`), applies dotfiles (best-effort), writes `/tmp/sofa-instructions.md` if set.
  3. Opens a **persistent `AgentConnection`** reporting `{ state: 'working' }` and sends `{ type: 'ready' }` (kept open until `job-result` is sent so `sofa-agent` keeps `agentState: 'working'` and `activity: true`!).
  4. Runs `setupCommand` (if set) via `spawn('bash', ['-lc', 'exec bash "$1"', 'setup', setupPath], { cwd: folder, detached: true })` (inheriting login PATH/`mise` identically to interactive `boot.ts`).
  5. Runs `spawn('pi', ['--print', ...(hasInstructions ? ['--append-system-prompt', instructionsPath] : []), '--', safePrompt], { cwd: folder, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })`, teeing stdout/stderr to `job.log` and container logs.
  6. On `SIGTERM`/`SIGINT`, forwards `SIGTERM` to `-child.pid` (process group), waits up to 5 s, disarms `agent.once('exit')`, stops `sofa-agent`, and exits cleanly without sending `job-result`.
  7. On completion, sanitizes/caps `reason` (`<= 500` chars, single line, non-empty fallback), sends `{ type: 'job-result', result }` to `sofa-agent`, awaits `{ ok: true }` (with no short 15 s socket timeout — waits until ack, agent exit, or `SIGTERM`), closes `AgentConnection`, disarms `agent.once('exit')`, stops `sofa-agent`, and exits `0` (since `restartPolicy: 'Never'`, kubelet never restarts it!).
- **`agent.ts`:** On `{ type: 'job-result', result }`, aborts/awaits any in-flight `sendReport` first (eliminating concurrent `version` races!), then retries `POST /internal/report` with `{ ready: true, agentState: result.status === 'succeeded' ? 'done' : 'error', jobResult: result }` on network/`5xx` until `200` or `401` (failing fast on non-`401` `4xx`), and replies `{ ok: true }`.

### 5. CLI (`apps/cli`)

| Command | Behavior |
| --- | --- |
| `sofa schedules [list] [--project <name>] [--json]` | `GET /v1/schedules[?project=...]`. Table (`PROJECT`, `NAME`, `CRON`, `TZ`, `FAILURES`, `PAUSED`, `LAST RUN`) or `"No schedules."`. |
| `sofa schedules new <project> <name> --cron <expr> [--tz <iana>] [--prompt <text> \| -f <path>] [--json]` | Rejects passing both `--prompt` and `--file`; opens editor for prompt when interactive and neither given; `POST /v1/schedules`. |
| `sofa schedules edit <ref> [--name <name>] [--cron <expr>] [--tz <iana>] [--prompt <text> \| -f <path>] [--json]` | Rejects `--prompt` + `--file`; with no edit flags opens YAML editor when interactive (or errors clearly when non-interactive); `PUT /v1/schedules/:id`. |
| `sofa schedules pause <ref> [--json]` | `POST /v1/schedules/:id/pause`. |
| `sofa schedules resume <ref> [--json]` | `POST /v1/schedules/:id/resume`. |
| `sofa schedules rm <ref> [--json]` | `DELETE /v1/schedules/:id` (`200 Schedule`), prints `"Removed schedule <project>/<name>"` (or JSON). |
| `sofa schedules run <ref> [--json]` | `POST /v1/schedules/:id/run`, upserts queued `Workspace` into `workspacesCache`, prints `formatNewWorkspace(workspace)`. |

`<ref>` resolves UUID -> `<project>/<name>` -> unique `<name>` across all schedules.

## Key Decisions & Assumed Defaults

**Decisions:**
- **`restartPolicy: 'Never'` + `activeDeadlineSeconds: 7200` + native K8s 1.35 sidecars for `job` Pods:** Guarantees `job` containers never re-run twice after exit or crash and enforces the 2-hour cap even during a control-plane outage.
- **Shared `PgBoss` owned by `main.ts` + advisory-locked `syncSchedules()`:** Eliminates circular dependencies between `WorkspaceManager` and `ScheduleManager` and prevents concurrent CRUD vs sync drift.
- **`FOR UPDATE` by `{id, tokenHash}` on `jobResult` + serialized `job-result` in `sofa-agent`:** Prevents in-flight `{ready: true}` heartbeats from causing stale-version `401`s that misclassify succeeded jobs as failed.
- **Reject `kind === 'job'` on `/sleep`, `/messages`, `/connect`, `/sync`, and `/retry`:** Keeps job lifecycle strictly single-shot (use `sofa schedules run` for a fresh run).
- **`DELETE /v1/schedules/:id` returns `200 Schedule`:** Matches `DELETE /v1/workspaces/:idOrName` and supports `sofa schedules rm <uuid> --json` cleanly.
- **Optional `projectId` scope on `ScheduleManager`:** Lets Phase 3 INF-72 Outpost MCP `schedule_*` tools enforce own-project isolation atomically in SQL with zero duplicated code.

**Assumed defaults:**
- **Time zone default:** `'UTC'`; missed occurrences during downtime: `missed: 'skip'`.
- **Manual `POST /v1/schedules/:id/run` on a paused schedule:** Allowed as a one-off test run (resets `failuresInARow` on success without unpausing; increments on failure without re-firing `OnSchedulePaused`).
- **`devCommand` skipped in `job` workspaces; `resume` resets `failuresInARow = 0`.**

## Acceptance Criteria (Test Gate)

**Automated checks & Vitest + Postgres 18 tests (`nat-e/sofa`, `pnpm check` & `pnpm test`):**
- [ ] **Migration & schema:** `prisma db migrate --no-advance-ref` and `prisma db verify` pass on Postgres 18; `Schedule` cascades on `Project` delete (`onDelete: Cascade`), `Workspace.scheduleId` sets null on `Schedule` delete (`onDelete: SetNull`), per-project uniqueness enforced.
- [ ] **Contract & API validation:** 5-field numeric cron + IANA tz + `boss.previewSchedule()` failure -> `400 VALIDATION_ERROR`; invalid UUID `:id` -> `404`; `?project=<unknown>` -> `200 []`; `DELETE /v1/schedules/:id` returns `200 Schedule` and leaves any in-flight job running; `DELETE /v1/projects/:name` unschedules cascaded schedules; `PUT` on a paused schedule does not re-schedule it; `MIN_CLI_VERSION` stays `'0.2.0'`.
- [ ] **Overlap, naming, interactive guards & concurrency:** long schedule name (`> 30` chars) derives valid `<= 30`-char workspace name (`21` + `-` + `8hex`) and retries on `23505`; cron skips cleanly when paused or overlapping; manual `/run` enforces `409` on pause/overlap and works on a paused schedule; `job` workspaces are rejected on `/sleep`, `/messages`, `/connect`, `/sync`, and `/retry`; `ScheduleManager` `projectId` scope enforces project isolation.
- [ ] **Job completion, races, timeout & 7-day retention:**
  - Concurrent `{ready: true}` heartbeat + immediate `jobResult: succeeded` never drops `jobResult` and archives Pod + PVC, resetting `failuresInARow = 0`; `jobResult` on `task` returns `400`.
  - Race between `POST /internal/report` `jobResult` and `Reconciler` 2 h timeout increments `failuresInARow` at most once.
  - 3 consecutive failures (mixing `jobResult: failed`, OOM/crash, `DeadlineExceeded`, and 2 h timeout) auto-pause at 3, unschedule cron, fire `OnSchedulePaused` once, and preserve failed job PVCs; reconciler auto-archives + deletes failed job PVCs at `>= 7 days` (`version + 1`, keeping `endedAt`) and skips `job` on idle sleep.
  - `buildPod` for `job` emits `restartPolicy: 'Never'`, `activeDeadlineSeconds: 7200`, native sidecars, and zero SSH config.
- [ ] **Pod runtime & CLI unit tests:** `boot.ts` (job mode) opens `job.log` before checkout, holds persistent `working` `AgentConnection`, runs `setupCommand` via `bash -lc`, runs `pi --print` with `detached: true`, forwards `-pid` `SIGTERM`, serializes `job-result` behind in-flight report, fails fast on non-`401` `4xx`; CLI tests cover all `sofa schedules` subcommands, `<ref>` resolution, `--prompt` + `--file` conflict, and `rm <uuid> --json`.

**Live end-to-end verification on `klabs-kflix-2770800`:**
- [ ] Schedule on a repo project and a 0-repo life project runs `pi --print` via cron and `sofa schedules run`, succeeds, resets `failuresInARow`, and deletes Pod + PVC.
- [ ] Failing schedule auto-pauses after 3 consecutive failures, unschedules from `pg-boss`, keeps failed job PVCs (`job.log` + Pi session JSONL), and `sofa schedules resume` re-enables it cleanly.

**High-risk areas (human diff check required):** `FOR UPDATE` single-overlap spawn & `jobResult` completion transactions, `markWorkspaceFailed` atomic failure counter & auto-pause, `buildPod` `restartPolicy: 'Never'` + native sidecars, reconciler 7-day PVC deletion CAS, and advisory-locked `pg-boss` schedule sync.
