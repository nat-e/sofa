# Prepare a ready copy of each project every night

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-66](https://linear.app/kotor/issue/INF-66/prepare-a-ready-copy-of-each-project-every-night)

## Goal & Outcome

Every night—and on demand via `sofa prepare <project>`—Sofa prepares a ready-to-use copy of each project on `kflix` with its repos checked out, dependencies installed, binaries built, and declared services migrated and seeded, then shuts every service down cleanly before committing the snapshot. New workspaces clone that copy with parallel copy-on-write reflinks before their services start, so Pi accepts typing within 20 seconds and the dev stack is ready within 60 seconds while using ~2% extra physical disk. If a nightly prepare fails or times out, the previous good copy stays active and the failure surfaces in `prepareError` (`sofa projects` and later `sofa inbox`).

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Prisma 8 schema & migration (`apps/api`):** add 5 prepare columns on `Project` (`preparedRunId`, `prepareRequest` enum `incremental | fresh`, `preparingRunId`, `preparingStartedAt`, `prepareTokenHash`) and `firstStartedAt` on `Workspace` (backfilling `firstStartedAt = createdAt` for existing `running`/`sleeping`/`asleep` rows).
  - **Shared contract (`packages/contract`):** additive `PrepareStateSchema`, `PrepareProjectRequestSchema`, `PrepareConfigSchema`, and additive `prepareState` on `ProjectSchema`/`ProjectSummarySchema` (`MIN_CLI_VERSION` stays `"0.2.0"`).
  - **Control plane (`apps/api`):**
    - Explicit `.select(...)` in `readProject()` (never spreading raw DB rows so `prepareTokenHash` and internal prepare columns never leak on `/v1/projects*`).
    - Private `:8081`: `POST /v1/projects/:name/prepare` (empty body or `{ fresh }`, `ProjectNameSchema` check), `DELETE /v1/projects/:name` locking `Project` `FOR UPDATE` (rejecting with `409 PROJECT_PREPARING` while active; reconciler reaps idle `prep-*` PVCs once deleted), and `PUT /v1/projects/:name` invalidating any active prepare run when config changes (clearing `preparing*`, deleting the superseded Pod at once and letting reconciler reap the rest).
    - Internal `:8082`: accept active `Project.prepareTokenHash` on `POST /internal/git-credential` **only** (`allowChezmoiFallback: false`, strictly read-only `{ contents: 'read', metadata: 'read' }` on `project.repos[]`, `klabs` denied). All other internal endpoints (`/internal/report`, `/internal/messages*`, `/internal/commands*`) return `401`.
    - Scheduling & manifests (`workspace-store.ts`, `workspace-manager.ts`, `workspace-manifests.ts`, `k8s.ts`): nightly `pg-boss` cron (`project.prepare-nightly`, queue created before `schedule()`), slot-aware single-concurrency prepare dispatch (`fillSlots` ordering `preparedAt ASC NULLS FIRST, name ASC`, re-checking preparability, transactional enqueue of `project.prepare-start` with `{ projectId, runId, fresh }`), prepare Pod/PVC manifests using Kubernetes 1.35 **native sidecar containers** (`initContainers` with `restartPolicy: Always`, `terminationGracePeriodSeconds: 120`, main container named `sofa-prepare`, `imagePullPolicy: Always`), and mounting `prep-<preparedRunId>` `readOnly: true` on first-start workspace Pods.
    - Reconciler (`reconciler.ts`, built on INF-63/INF-65): monitor `prep-<runId>` Pods via narrow `ClusterPreparePod`/`ClusterPreparePvc` + `deletePreparePod`/`deletePreparePvc`/`getPreparePod`, validate clean sidecar exit codes `{0, 130, 143}` before atomic swap, keep previous copy untouched on failure, invoke `OnPrepareFailed`, and reap superseded/orphan `prep-*` PVCs only once unreferenced and past 60 s post-swap grace (tracking just-swapped PVCs in `protectedPvcs` during the swap pass).
  - **Pod runtime (`packages/pod`):**
    - `/opt/sofa/init-workspace.js` (`src/bin/init-workspace.ts` + `src/clone-prepared.ts`): parallelized CoW reflink clone (platform-aware `cp` flags, 8 workers, preserving `.sofa-cloning` during crash-recovery wipe, `chmod u+rwx` before deleting `0o555` dirs, descending ancestors of excluded paths & filtering sockets), writing `/workspace/.sofa-from-prepared` only when cloning `/prepared`.
    - `/opt/sofa/prepare.js` (`src/bin/prepare.ts`): **async** `spawn`/`execFile` for `git` and `setupCommand` (never blocking Node's event loop so in-process `/tmp/sofa-agent.sock` serves `git-credential` RPCs without deadlocking!), signal forwarding, repo pruning (`chmod u+rwx` before `rmSync`), `repos` ordered by `position ASC`.
    - `packages/pod/src/boot.ts`: runs `git fetch --depth=1` + `git checkout --force -B <branch> FETCH_HEAD --` **only** when `/workspace/.sofa-from-prepared` exists (decoupled from `startedMarker` so wake/retry never risks user commits/uncommitted files!), then unlinks `.sofa-from-prepared`.
  - **CLI (`apps/cli`):** `sofa prepare <project> [--fresh] [--wait] [--json]` and a `PREPARED` column in `sofa projects`.
- **Out of scope:**
  - `nat-e/klabs` manifest, RBAC, NetworkPolicy, or Terraform changes (INF-55/INF-57 already cover `prep-*` Pods and PVCs with zero new permissions).
  - `images/workspace/Dockerfile` changes (already copies `packages/pod/dist` to `/opt/sofa`).
  - `ntfy` push delivery and `sofa inbox` CLI (Phase 4 `INF-77`).
  - Per-project custom prepare schedules or prepared copies for zero-work projects (`life`).

## Architecture & Boundaries

```mermaid
flowchart LR
  CLI["sofa CLI\nprepare · projects"] -->|"Tailscale HTTPS"| API_PRIV["apps/api (:8081)\nPOST /v1/projects/:name/prepare"]

  subgraph cp ["apps/api (Node 26)"]
    CRON["pg-boss cron\nproject.prepare-nightly\n(0 3 * * *)"]
    SCHED["fillSlots() + project.prepare-start\n(max 1 prepare; shares large slots)"]
    REC["Reconciler\n(swap on clean Succeeded,\nreap unreferenced prep-* PVCs)"]
    GIT["POST :8082/internal/git-credential\n(read-only, no chezmoi fallback)"]
  end

  PG[("Postgres 18\nProject + Workspace + pgboss")]
  K8S["K8s API\nns: sofa-workspaces"]

  subgraph ns_ws ["Namespace: sofa-workspaces (restricted PSS, hostUsers: false)"]
    OLD_PVC[("PVC prep-<old>\n(active readOnly)")]
    NEW_PVC[("PVC prep-<new>\n(staging RW -> active RO)")]
    PREP_POD["Pod prep-<new> (restartPolicy: Never, grace 120s)\n1. init-prepare (reflink old -> new)\n2. service sidecars (restartPolicy: Always)\n3. sofa-prepare (async git + setupCommand)"]
    WS_POD["Pod ws-<id> (first start)\n1. init-workspace (reflink + .sofa-from-prepared)\n2. workspace + services"]
  end

  API_PRIV --> PG
  CRON --> PG
  API_PRIV & CRON --> SCHED --> K8S
  REC <--> PG
  REC <--> K8S
  PREP_POD -->|"Bearer prepareToken"| GIT
  PREP_POD -.->|"RO seed"| OLD_PVC
  PREP_POD -->|"RW"| NEW_PVC
  WS_POD -.->|"RO clone in init-workspace"| OLD_PVC
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `packages/contract` | Additive `PrepareState`, `PrepareProjectRequest`, `PrepareConfig`, `Project.prepareState` | Break older CLIs (`MIN_CLI_VERSION` stays `"0.2.0"`) or leak internal prepare columns |
| `apps/api/src/project-store.ts` & `workspace-store.ts` | Explicit `.select(...)` on `Project`, atomic prepare request/claim/complete/fail/invalidate queries, `authenticatePrepare()`, `fillSlots()`, `Workspace.firstStartedAt` | Spread raw `Project` DB rows; overwrite `preparedRunId`/`preparedAt` on failure; leak `prepareTokenHash` |
| `apps/api/src/workspace-manifests.ts` & `k8s.ts` | `buildPreparePvc`, `buildPreparePod` (`sofa-prepare`, native sidecars, `imagePullPolicy: Always`), `ws-<id>` `/prepared` RO mount, narrow `ClusterPreparePod`/`ClusterPreparePvc` + `deletePreparePod`/`deletePreparePvc`/`getPreparePod` | Mix `ws-*` and `prep-*` types/deleters; name container `prepare` (collides with user services); pass `secretName` or `SOFA_PREPARE_TOKEN` to sidecars |
| `apps/api/src/reconciler.ts` | Monitoring `prep-*` Pods, validating sidecar exit codes `{0, 130, 143}`, atomic swap, `OnPrepareFailed`, reaping superseded `prep-*` PVCs only when unreferenced and past 60 s post-swap grace | Delete active or just-swapped `prep-*` PVCs, delete referenced PVCs, or delete anything on K8s list error |
| `packages/pod` (`init-workspace`, `clone-prepared`, `prepare`, `boot`) | Parallel CoW reflink clone (platform-aware `cp`), sentinel-guarded init + `.sofa-from-prepared`, async `prepare.ts` + git-credential socket, first-boot branch checkout gated ONLY on `.sofa-from-prepared` | Block Node event loop with `spawnSync` during `prepare.ts`; hardcode project paths; gate force-checkout on `startedMarker` |
| `apps/cli` | `sofa prepare <project> [--fresh] [--wait] [--json]` and `PREPARED` column in `sofa projects` | Talk to Kubernetes directly |

## Data Model & Interfaces

### 1. Prisma 8 Contract (`apps/api/src/prisma/contract.prisma`)

Migration `add_prepared_copies` adds 5 columns to `Project` and 1 column to `Workspace` (and backfills `UPDATE "Workspace" SET "firstStartedAt" = "createdAt" WHERE state IN ('running', 'sleeping', 'asleep') AND "firstStartedAt" IS NULL`):

```prisma
enum PrepareMode {
  @@type("pg/text@1")
  incremental
  fresh
}

// Added to model Project (next to existing preparedAt & prepareError):
/// Active prepared copy run ID (`PVC/prep-<id>`) that new workspaces clone from.
preparedRunId      Uuid?        @unique
/// Pending prepare request mode (`incremental` or `fresh`), null when none queued.
prepareRequest     PrepareMode?
/// Active prepare run ID (`Pod/prep-<id>` and staging `PVC/prep-<id>`), null when idle.
preparingRunId     Uuid?        @unique
/// When the active prepare run was claimed (for timeout enforcement).
preparingStartedAt DateTime?
/// SHA-256 hex hash of the active prepare pod's read-only GitHub credential token.
prepareTokenHash   String?      @unique

// Added to model Workspace:
/// When the workspace first reached `running`; null means first start may clone `/prepared`.
firstStartedAt     DateTime?
```

- `readProject()` explicitly selects only public `Project` columns (never spreading raw DB rows — `prepareTokenHash`, `preparedRunId`, `preparingRunId` are never exposed).
- `replaceProject()` (`PUT /v1/projects/:name`) edits `editableColumns(config)`: if `preparingRunId !== null` when config changes, invalidates the stale run (`preparingRunId = null`, `preparingStartedAt = null`, `prepareTokenHash = null`, evicting its GitHub cache), then deletes its Pod at once if Kubernetes answers within 2 s, so that it does not overlap a new large start (reconciler reaps the PVC, and the Pod if that failed); if the edited project is no longer preparable, also clears `prepareRequest = null`.
- `recordReport()` sets `firstStartedAt = COALESCE("firstStartedAt", now())` on `starting -> running`.

### 2. Shared Contract (`packages/contract`)

Strictly additive (`MIN_CLI_VERSION = "0.2.0"`):
- `PrepareStateSchema`: `z.enum(['idle', 'queued', 'running'])`.
- `PrepareProjectRequestSchema`: `z.strictObject({ fresh: z.boolean().default(false) })`.
- `PrepareConfigSchema`: `{ repos: Array<{ name: string; url: string; defaultBranch: string }>, setupCommand: string | null }` (`repos` ordered by `position ASC`).
- `ProjectSchema` & `ProjectSummarySchema` add `prepareState: PrepareStateSchema` (`preparingRunId !== null ? 'running' : prepareRequest !== null ? 'queued' : 'idle'`).

### 3. Prepare Lifecycle, API & Reconciler (`apps/api`)

**Private API (`:8081`, under `/v1/projects`, behind CLI version gate):**
`ApiErrorCode` adds `'PROJECT_NOT_PREPARABLE'` and `'PROJECT_PREPARING'`.

| Method & Path | Request | Success | Error codes |
| --- | --- | --- | --- |
| `POST /v1/projects/:name/prepare` | Empty body or `PrepareProjectRequest` JSON (`{ fresh?: boolean }`) | `202` `Project` | `400 VALIDATION_ERROR`, `404 NOT_FOUND`, `409 SOFA_PAUSED \| PROJECT_PAUSED \| PROJECT_NOT_PREPARABLE` |
| `DELETE /v1/projects/:name` | — | `204` No Content | `404 NOT_FOUND`, `409 PROJECT_HAS_WORKSPACES \| PROJECT_PREPARING` |

- `POST /v1/projects/:name/prepare` validates `:name` with `ProjectNameSchema`, handles empty body cleanly (`text.trim() === ''` -> `{ fresh: false }`), locks `Project` `FOR UPDATE`, checks `!settings.paused`, `!project.paused`, and preparability (`repos.length > 0 || services.length > 0 || setupCommand !== null`). Sets `prepareRequest = (prepareRequest === 'fresh' || fresh) ? 'fresh' : 'incremental'` (so even if a run is currently active, one follow-up run is cleanly queued rather than silently dropped!), commits, sends `workspace.schedule`, and returns `202` `Project`.
- `DELETE /v1/projects/:name` locks `Project` `FOR UPDATE`, rejects with `409 PROJECT_PREPARING` if `preparingRunId !== null`, and deletes the project (reconciler reaps any idle `prep-<preparedRunId>` PVC once the row is gone).

**Internal API (`:8082`):**
- `POST /internal/git-credential` tries `authenticateWorkspace` first; if null, tries `authenticatePrepare(database, token)` (`Project.prepareTokenHash` where `preparingRunId IS NOT NULL`, `timingSafeEqual`). Always passes `allowChezmoiFallback: false` (never allowing prepare pods to read private `nat-e/dotfiles`), scopes permissions strictly to `{ contents: 'read', metadata: 'read' }` on `project.repos[]` (enforcing `HARD_DENIED_REPOS ∪ SOFA_GITHUB_DENIED_REPOS`), and uses cache scope `prep:${runId}` evicted on completion/failure/invalidation. All other internal endpoints (`/internal/report`, `/internal/messages*`, `/internal/commands*`) return `401`.

**Scheduling & slot sharing (`apps/api/src/workspace-store.ts`, `workspace-manager.ts`):**
- Create queues `project.prepare-nightly` (`policy: 'singleton'`) and `project.prepare-start` (`policy: 'exclusive'`, `expireInSeconds: 60`, `retryLimit: 4`, `retryDelay: 5`, `retryBackoff: true`) **before** calling `boss.schedule('project.prepare-nightly', SOFA_PREPARE_CRON, null, { tz: SOFA_PREPARE_TIMEZONE, singletonKey: 'nightly' })` and `boss.work('project.prepare-start', { includeMetadata: true }, ...)`.
- `project.prepare-nightly` checks `!settings.paused`, sets `prepareRequest = COALESCE("prepareRequest", 'incremental')` on all non-paused preparable projects where `preparingRunId IS NULL`, and triggers `workspace.schedule`.
- `fillSlots()` (under `pg_advisory_xact_lock(57)`):
  1. Counts active `large` workspaces **plus** any project with `preparingRunId IS NOT NULL && size === 'large'` toward `largeCount`.
  2. Starts queued workspaces first.
  3. If zero projects currently have `preparingRunId !== null`, picks the next non-paused preparable project with `prepareRequest IS NOT NULL` ordered by `preparedAt ASC NULLS FIRST, name ASC` where `size !== 'large' || largeCount < maxLargeWorkspaces`, atomically reads `fresh = (prepareRequest === 'fresh')`, sets `preparingRunId = uuid7()`, `preparingStartedAt = now()`, `prepareRequest = null`, and enqueues `project.prepare-start` (`{ projectId, runId, fresh }`) using the transaction `SqlExecutor`.
- `project.prepare-start`: loads project (exiting if `preparingRunId !== runId`). If `prepareTokenHash !== null` (crash retry), checks `cluster.getPreparePod(runId)` first — if the Pod already exists, exits cleanly without killing a healthy run! Otherwise writes fresh `prepareTokenHash`, calls `createPvc(buildPreparePvc(...))` + `createPod(buildPreparePod(...))` (handling `PodAlreadyExistsError` via backoff retry). On permanent error or retry exhaustion (`job.retryCount >= job.retryLimit`), calls `failPrepare()`, deletes staging Pod + PVC, and triggers `workspace.schedule`.

**Kubernetes client & Prepare Pod manifest (`apps/api/src/k8s.ts`, `workspace-manifests.ts`):**
- Add `pvcClaimNames: string[]` on `ClusterPod`; add narrow `ClusterPreparePod` / `ClusterPreparePvc` (`runId: string`) and `listPreparePods()`, `listPreparePvcs()`, `getPreparePod(runId)`, `deletePreparePod(runId, options?)`, `deletePreparePvc(runId, options?)` on `WorkspaceCluster` (strictly scoped to `sofa.k-labs.io/prepare-run-id` and `prep-<runId>`).
- **Prepare PVC & Pod (`prep-<runId>` in `sofa-workspaces`):**
  - Labels: `app.kubernetes.io/managed-by: sofa`, `sofa.k-labs.io/prepare-run-id: <runId>`, `sofa.k-labs.io/project: <project.name>`, `sofa.k-labs.io/size: <project.size>` (never `workspace-id`).
  - Pod spec: `restartPolicy: 'Never'`, `activeDeadlineSeconds: 1800`, `terminationGracePeriodSeconds: 120`, `priorityClassName: sofa-workspace`, `kflix` placement, `hostUsers: false`, `shareProcessNamespace: false`, `automountServiceAccountToken: false`, `enableServiceLinks: false`, UID/GID/fsGroup `1000`, `RuntimeDefault` seccomp, pod-level `spec.resources` (`1Gi` / `8Gi`).
  - Volumes: `workspace` (`PVC/prep-<runId>`), optional `prepared` (`PVC/prep-<preparedRunId>`, `readOnly: true` when `!fresh && preparedRunId !== null`), `runtime` (`emptyDir`, `Memory`, `64Mi`), `dshm` (`emptyDir`, `Memory`, `512Mi`).
  - `initContainers`:
    1. `init-prepare` (`imagePullPolicy: 'Always'`): `node /opt/sofa/init-workspace.js --mode prepare [--prepared /prepared] ...` (wipes `/workspace` cleanly first so crash-retried prepares never inherit dirty files, then reflinks `/prepared` if mounted, creates dirs and `00755` `/runtime/<service>/<idx>`).
    2. **Native sidecar service containers (`0..N`):** each `Project.services[]` with `restartPolicy: 'Always'`, `ServiceVariable`s only, and service mounts.
  - `containers`: single **`sofa-prepare`** container (`SOFA_WORKSPACE_IMAGE`, `imagePullPolicy: 'Always'`, `command: ['tini', '--', 'node', '/opt/sofa/prepare.js']`), env `HOME=/workspace/home`, `SOFA_WORKSPACE=1`, `SOFA_PREPARE=1`, `GIT_TERMINAL_PROMPT=0`, `SOFA_API_INTERNAL_URL`, `SOFA_PREPARE_TOKEN`, `SOFA_PREPARE_CONFIG` (64 KiB cap, `$`-escaped), optional `envFrom: [{ secretRef: { name: project.secretName } }]`.
- **Workspace Pod update (`buildPod`):** When `workspace.firstStartedAt === null && project.preparedRunId !== null`, mounts `PVC/prep-<preparedRunId>` `readOnly: true` at `/prepared` on `init-workspace` only.

**Reconciler prepare rules & safe PVC retirement (`apps/api/src/reconciler.ts`):**
- Snapshots all 4 cluster lists (`listPods`, `listPvcs`, `listPreparePods`, `listPreparePvcs`) **before** querying Postgres; any list error aborts cleanly.
- **Evaluating active `Project.preparingRunId`:**
  - `pod.phase === 'Succeeded'`: accept ONLY if `init-prepare` and `sofa-prepare` have `terminatedExitCode === 0`, zero containers were `OOMKilled`, and **every sidecar** (`initContainers` excluding `init-prepare`) has `terminatedExitCode` in `{0, 130, 143}` (catching `SIGKILL` `137`, crash exits `1..127`/`134`/`139`, and `null`, while allowing clean `SIGINT`/`SIGTERM` exits from Postgres and `s6-overlay`/`.NET`). On pass -> atomic DB swap (`preparedRunId = runId`, `preparedAt = now()`, `prepareError = null`, clear `preparing*`), add the just-swapped `oldPreparedPvcName` to `protectedPvcs` for the remainder of this pass, evict GitHub cache, delete `Pod/prep-<runId>` (`{ uid }`), keep `PVC/prep-<runId>`, trigger `workspace.schedule`.
  - Failure conditions: `pod.phase === 'Failed'` (`OOMKilled` -> `DeadlineExceeded` -> `Evicted` -> exit code), fatal startup error while `Pending`/`Running` (`OOMKilled`, `CrashLoopBackOff`, `ImagePullBackOff`, `InvalidImageName`, `CreateContainerConfigError`, `CreateContainerError`, `RunContainerError`, `init-prepare` exit != 0), missing pod past `180 s`, or `now - preparingStartedAt > 1_860_000`. On fail -> record sanitized single-line `prepareError` (`<= 500` chars), clear `preparing*` keeping `preparedRunId`/`preparedAt` untouched, evict GitHub cache, invoke `OnPrepareFailed`, delete `Pod/prep-<runId>` + staging `PVC/prep-<runId>` (`{ uid }`), trigger `workspace.schedule`.
- **Reaping superseded & orphan `prep-*` resources:**
  - `referencedPvcs = new Set([...wsPods, ...prepPods].flatMap(p => p.pvcClaimNames))`
  - `protectedPvcs = new Set([all Project.preparedRunId -> prep-<id>, all Project.preparingRunId -> prep-<id>, any oldPreparedPvc swapped in this pass])`
  - Delete any `Pod/prep-<runId>` not matching an active `Project.preparingRunId` (with `age >= 60 s` guard) using `{ uid }`.
  - Delete any `PVC/prep-<runId>` where `!protectedPvcs.has(pvc.name)`, `!referencedPvcs.has(pvc.name)`, `age(pvc.createdAt) >= 60 s`, and no project swapped `preparedAt` within `60 s` of `listStartedAt` (using post-swap timestamps) using `{ uid }`.

### 4. Pod Runtime (`packages/pod`)

- **`clonePrepared(src, dst)` (`src/clone-prepared.ts`):**
  - Adaptive tree splitter (depth <= 4, `>= 16` entries) that **always descends** along ancestors of excluded paths (`home/.local/state/sofa/started`), skips `.sofa-initialized`, `.sofa-cloning`, `.sofa-from-prepared`, `home/.local/state/sofa/started`, and Unix sockets/FIFOs (filtered via `readdir({ withFileTypes: true })`).
  - Runs 8 concurrent `cp` workers with platform-aware flags (`['-a', '--reflink=auto', '-t', targetDir, '--', ...batch]` on Linux; `['-a', '--', ...batch, targetDir]` on macOS for local tests), restoring skeleton dir `mode` and `mtime` bottom-up.
- **`init-workspace.js` (`src/bin/init-workspace.ts`):**
  - Wipe helper recursively `chmod u+rwx`s directories before removing them (handles `0o555` Go/git/`node_modules` dirs) and **preserves `.sofa-cloning` while deleting all other entries** (crash-safe wipe!).
  - `--mode workspace`: if `.sofa-initialized` exists -> skip clone; else if `.sofa-cloning` exists -> wipe siblings keeping `.sofa-cloning` and re-clone; else if `/workspace/repos` or `/workspace/home` has entries (legacy workspace) -> write `.sofa-initialized` and skip; else if `--prepared <dir>` exists -> write `.sofa-cloning`, run `clonePrepared`, write `/workspace/.sofa-from-prepared`, atomically rename `.sofa-cloning` -> `.sofa-initialized`. Creates all `--dir` and `chmodSync(0o755)` `--runtime-dir` paths.
  - `--mode prepare`: wipes `/workspace` cleanly (with `chmod u+rwx`), clones `--prepared <dir>` if present (never writing `.sofa-initialized` or `.sofa-from-prepared`), creates all `--dir` and `0o755` `--runtime-dir` paths.
- **`prepare.js` (`src/bin/prepare.ts`):**
  - Hosts `/tmp/sofa-agent.sock` (`0600`) forwarding `{ type: 'git-credential' }` RPCs using `SOFA_PREPARE_TOKEN`, then deletes `SOFA_PREPARE_TOKEN` and `SOFA_PREPARE_CONFIG` from `process.env`.
  - Runs **all** `git` commands and `setupCommand` **asynchronously** (`spawn`/`execFile` Promises, never `spawnSync`, so the Node event loop stays free to serve `/tmp/sofa-agent.sock`!), forwarding `SIGTERM`/`SIGINT` to the active child and exiting `status ?? 1` on signal exit.
  - Prunes removed repo dirs (`chmod u+rwx` before `rmSync`), updates/clones each repo (`position ASC`) on `defaultBranch` preserving gitignored build artifacts, runs `setupCommand` in `startFolder` (`/workspace/repos/<repos[0].name>` or `/workspace/home`), removes any `/workspace/home/.local/state/sofa/started`, closes the socket, and exits.
- **`boot.ts` (`packages/pod/src/boot.ts`):**
  - Checks `existsSync('/workspace/.sofa-from-prepared')` (NOT `startedMarker`!): when present, runs `git remote set-url origin` + `git fetch --depth=1` + `git checkout --force -B <branch> FETCH_HEAD --` + `pre-push` hook, then unlinks `.sofa-from-prepared` before starting tmux/Pi. On every subsequent wake/retry (`.sofa-from-prepared` absent), runs best-effort `git fetch` only, never risking user commits or uncommitted work.

### 5. CLI (`apps/cli`)

| Command | Behavior |
| --- | --- |
| `sofa prepare <project> [--fresh] [--wait] [--json]` | Calls `POST /v1/projects/${encodeURIComponent(project)}/prepare` (`{ fresh }`). Default prints `"Queued prepare for <name>"` or `"Prepare is already running for <name>"` (or JSON). `--wait` polls `GET /v1/projects/:name` every 3 s until `prepareState === 'idle'` (also exiting `1` with a clear notice if `project.paused` becomes `true` while `queued`), printing `"Prepared <name> (<preparedAt>)"` (`0`) or `"Prepare failed for <name>: <prepareError>"` (`1`). |
| `sofa projects [--json]` | Adds `PREPARED` column with strict precedence: `running` > `queued` > `failed` (when `prepareError !== null`) > UTC `YYYY-MM-DD HH:MM` (when `preparedAt !== null`) > `-`. |

## Key Decisions & Assumed Defaults

**Decisions:**
- **Kubernetes 1.35 native sidecar containers (`initContainers` with `restartPolicy: Always`, `terminationGracePeriodSeconds: 120`) inside a `restartPolicy: Never` Pod:** Cleanly stops Postgres (`SIGINT`) and `*arr` (`SIGTERM`) in reverse order on `sofa-prepare` exit `0` with zero `batch/jobs` RBAC changes, while reconciler verifies every sidecar exited in `{0, 130, 143}` with zero `OOMKilled`.
- **Clone `/prepared` in `init-workspace` (before regular containers start) + `/workspace/.sofa-from-prepared` sentinel:** Services boot directly from the seeded DB/configs, and `boot.ts` never relies on `startedMarker` to decide whether to force-checkout branches.
- **Async `prepare.ts`:** Prevents event-loop deadlock on in-process `/tmp/sofa-agent.sock` during `git fetch` / `git lfs fetch` / `setupCommand`.
- **5 columns on `Project` (`prepareRequest PrepareMode?`, `preparedRunId Uuid?`) + explicit `.select(...)` in `readProject()`:** Eliminates invalid boolean pairs, hides K8s PVC naming from Postgres, and guarantees `prepareTokenHash` never leaks on `/v1/projects*`.
- **Defer superseded `prep-*` PVC deletion to reconciler (checking `pvcClaimNames`, `protectedPvcs`, and 60 s post-swap grace):** Prevents `Terminating` PVC pin-ups and eliminates `workspace.start` races.
- **Share `maxLargeWorkspaces` (workspaces prioritized, max 1 prepare Pod cluster-wide) + `allowChezmoiFallback: false` on prepare tokens:** Protects `kflix` RAM and prevents untrusted `setupCommand` from reading private dotfiles.

**Assumed defaults:**
- **Nightly schedule:** `SOFA_PREPARE_CRON = "0 3 * * *"` and `SOFA_PREPARE_TIMEZONE = "UTC"`.
- **Timeouts & grace windows:** `activeDeadlineSeconds: 1800` (30 min), `terminationGracePeriodSeconds: 120`, `180 s` missing-pod grace, `60 s` post-swap PVC retirement grace.
- **Parallel clone concurrency:** `8` concurrent `cp` workers (4.6 s on Watch Club's 130k files in INF-50).
- **Skip zero-work projects nightly:** 0 repos + 0 services + null `setupCommand` (`life`) return `409 PROJECT_NOT_PREPARABLE`.

## Acceptance Criteria (Test Gate)

**Automated checks & Vitest + Postgres 18 tests (`nat-e/sofa`):**
- [ ] `pnpm check`, `pnpm test`, and `pnpm build` pass cleanly; `prisma db migrate --no-advance-ref` (incl. `firstStartedAt` backfill) and `prisma db verify` succeed on Postgres 18.
- [ ] **Prepare API, scheduling, security & slot sharing (Postgres 18 + fake `WorkspaceCluster`):**
  - `GET`/`POST`/`PUT` `/v1/projects*` NEVER include `prepareTokenHash`, `preparedRunId`, or `preparingRunId`.
  - `POST /v1/projects/:name/prepare` handles empty body & `{ fresh }`, queues follow-up when already running, rejects paused/zero-work projects (`409`); `DELETE /v1/projects/:name` locks `FOR UPDATE` (`409 PROJECT_PREPARING` when active; reconciler reaps idle `prep-*` PVC after delete); `PUT /v1/projects/:name` invalidates an active prepare run cleanly.
  - Nightly cron queues non-paused preparable projects; `fillSlots()` orders `preparedAt ASC NULLS FIRST, name ASC`, enforces max 1 prepare, counts `large` prepares against `maxLargeWorkspaces`, and prioritizes queued workspaces.
  - `POST /internal/git-credential` accepts active `prepareTokenHash` with `{ contents: 'read', metadata: 'read' }`, denies `klabs` AND denies `SOFA_CHEZMOI_REPO` (`allowChezmoiFallback: false`), revokes immediately on completion/failure, and `/internal/report`, `/internal/messages*`, `/internal/commands*` return `401`.
- [ ] **Reconciler swap, sidecar validation, failure preservation & PVC retirement:**
  - `Succeeded` accepts sidecar exits `{0, 130, 143}` and rejects `1`, `134`, `137`, `139`, `null`, or `OOMKilled`; clean pass swaps `preparedRunId`/`preparedAt`, protects `oldPreparedPvc` during the swap pass, deletes Pod, keeps PVC; failures keep previous copy untouched, invoke `OnPrepareFailed`, delete staging Pod + PVC.
  - Superseded `prep-*` PVCs are kept while referenced in `pvcClaimNames` or within 60 s of swap, then deleted with `{ uid }`; `ws-*` and `prep-*` paths stay disjoint; K8s list errors abort safely.
  - First-start workspace Pod (`firstStartedAt === null`) mounts `/prepared` RO on `init-workspace`; subsequent wakes/retries omit it.
- [ ] **Pod runtime & CLI unit tests (`packages/pod`, `apps/cli`):**
  - `clonePrepared` clones nested trees in parallel (macOS & Linux `cp`), preserves symlinks/`0o555` dirs/mtimes, excludes sentinels, `home/.local/state/sofa/started`, and Unix sockets; `init-workspace` recovers safely from mid-wipe crash preserving `.sofa-cloning`, wipes `0o555` dirs, writes `.sofa-from-prepared` only on prepared clone, and preserves legacy workspaces.
  - `prepare.ts` serves `/tmp/sofa-agent.sock` git credentials **concurrently** during async `git fetch` and `setupCommand` (no event-loop deadlock!), prunes removed `0o555` repos, strips `SOFA_PREPARE_TOKEN`.
  - `boot.ts` force-checks out `sofa/<name>` ONLY when `.sofa-from-prepared` exists (unlinking it after) and preserves uncommitted work on wake/retry even if `startedMarker` is absent.
  - CLI tests cover `sofa prepare [--fresh] [--wait] [--json]` (incl. pause-while-waiting exit) and `sofa projects` `PREPARED` precedence.

**Live end-to-end verification on `klabs-kflix-2770800`:**
- [ ] **Cold & incremental prepare (`watch_club`):** `sofa prepare watch_club --wait` runs `./scripts/workspace/setup.sh` against all 5 native sidecars under `hostUsers: false` + pod-level `8Gi`, stops every sidecar cleanly within `120 s` (verifying actual exit codes in `{0, 130, 143}` and PG `DBState: shut down`), commits `prep-<runId>`, and a second incremental run completes faster sharing XFS extents.
- [ ] **<20 s workspace start & isolation:** `sofa new watch_club "prepared copy test"` clones `prep-<runId>` in `init-workspace` (~5 s, <150 MB extra host disk), boots Postgres from the seeded DB, checks out `sofa/<name>`, accepts typing in Pi within **20 seconds**, and brings the dev stack up within **60 seconds**. Dropping tables leaves a second new workspace unaffected.
- [ ] **Failed night keeps previous copy & safe PVC retirement:** Failing `setupCommand` records `prepareError`, cleans up failed staging Pod/PVC, and leaves new workspaces cloning cleanly from the previous copy. After a subsequent good prepare, the old `prep-*` PVC stays alive while an older workspace runs and is reaped automatically once that workspace sleeps or is removed.

**High-risk areas (human diff check required):** `readProject()` explicit `.select(...)` (no `prepareTokenHash` leak), reconciler `prep-*` PVC retirement guards, native sidecar exit-code validation, `init-workspace` crash-safe wipe/sentinels, `boot.ts` `.sofa-from-prepared` gating, and `prepareTokenHash` read-only + no-chezmoi scoping.
