# Recover when a workspace or Sofa crashes

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-63](https://linear.app/kotor/issue/INF-63/recover-when-a-workspace-or-sofa-crashes)

## Goal & Outcome

Detect crashed, OOM-killed, evicted, or disappeared workspace pods—and recover cleanly when `sofa-api` or the `kflix` server restarts mid-operation—so a broken workspace clearly reports why it failed, frees its slot, leaves no orphan pods or volumes behind, emits a failure alert hook, and can be retried with `sofa retry <workspace>` without losing uncommitted files or service data on its volume.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Cluster reconciler (`apps/api/src/reconciler.ts`):** immediate non-blocking startup pass plus 30-second non-overlapping loop guarded by `Database.tryWithAdvisoryLock()`, comparing `sofa-workspaces` Pods/PVCs against Postgres state, enforcing the single 300 s `starting` timeout (retiring INF-57's separate `workspace.start-timeout` queue), marking dead workspaces `failed`, freeing slots, and reaping orphan Pods/PVCs with K8s UID preconditions.
  - **Kubernetes client extensions (`apps/api/src/k8s.ts`):** add paginated `listPods()` and `listPvcs()` (`limit=500`, URL-encoded `continue`, scoped to `app.kubernetes.io/managed-by=sofa,sofa.k-labs.io/workspace-id` and `ws-<id>` names); label created Pods with `sofa.k-labs.io/start-version`; expose `uid` and `startVersion` on `ClusterPod` (`uid` on `ClusterPvc`); accept `{ timeoutMs?: number; uid?: string }` on `deletePod`/`deletePvc` (sending K8s `DeleteOptions.preconditions.uid`, treating `409`/`404` as no-op); make `createPod` throw `PodAlreadyExistsError` on `409`.
  - **Advisory lock helper (`apps/api/src/database.ts`):** `database.tryWithAdvisoryLock(lockKey, fn)` checking out one `PoolClient` with a temporary error listener, acquiring/releasing session-level `pg_try_advisory_lock`, and destroying the client (`release(true)`) if errored or unlock fails.
  - **Unified failure transition & alert hook (`apps/api`):** single atomic `markWorkspaceFailed()` helper used by the reconciler and `workspace.start`, clearing `tokenHash`, `sshHostPublicKey` (aligned with INF-58), `waitingFor`, and resetting `agentState = 'idle'`, invoking `OnWorkspaceFailed` once per transition.
  - **Volume-safe retry & crash-safe queue updates (`apps/api`):** `POST /v1/workspaces/:idOrName/retry` (`failed -> queued`, keeping `PVC/ws-<id>` intact, refreshing `lastActiveAt`), configuring `workspace.start` with `expireInSeconds: 60`, `retryLimit: 4`, `retryDelay: 5`, `retryBackoff: true`, and `includeMetadata: true`, preserving PVCs on `starting -> failed`, handling `409` stale-pod replacement in `workspace.start`, and making `workspace.cleanup` re-check DB state before deleting Pods or PVCs.
  - **CLI (`apps/cli`):** `sofa retry <workspace> [--json]`, plus showing a `REASON` column (`"-"` when null) in `sofa ls`'s human table whenever any listed workspace has a non-null `failureReason` (keeping `--tsv` and `--json` unchanged).
- **Out of scope:**
  - Prisma schema migrations, `packages/contract` breaking changes (`MIN_CLI_VERSION` stays `"0.2.0"`), and `nat-e/klabs` manifest/RBAC changes (INF-57 already provisioned `Workspace.failureReason` and `Role/sofa-api-workspaces` `list` rights on `pods`/`persistentvolumeclaims`).
  - `ntfy` delivery and `sofa inbox` CLI command (Phase 4 `INF-77`; `failed` workspaces are already queryable from `Workspace.state`).
  - Sleep/wake (`sleeping`/`asleep` transitions) and prepared copies (Phase 2; INF-63 preserves their PVCs and ignores non-`ws-<id>` resources).

## Architecture & Boundaries

```mermaid
flowchart LR
  CLI["sofa CLI\nretry / ls"] -->|"Tailscale HTTPS"| API_PRIV["apps/api (:8081)\nPOST /v1/workspaces/:idOrName/retry"]

  subgraph cp ["apps/api (single Node 26 process)"]
    REC["Reconciler loop\n(startup + 30s timer,\ntryWithAdvisoryLock)"]
    FAIL["markWorkspaceFailed()\n(atomic CAS + OnWorkspaceFailed)"]
    Q["pg-boss workers\nschedule / start / cleanup"]
    K8S["WorkspaceCluster\n(listPods, listPvcs, getPod,\ncreate/delete with uid)"]
    HOOK["OnWorkspaceFailed\n(Phase 1: structured log\nPhase 4: ntfy)"]
  end

  PG[("Postgres 18\nWorkspace + pgboss")]
  CLUSTER["K8s API\nns: sofa-workspaces"]

  API_PRIV --> PG
  API_PRIV -->|"send workspace.schedule"| Q
  REC -->|"1. listPods + listPvcs"| K8S
  REC -->|"2. read Workspaces"| PG
  REC -->|"3. fail crashed / timed-out"| FAIL
  REC -->|"4. reap orphans (uid precondition)"| K8S
  REC -->|"5. free slot"| Q
  Q --> FAIL
  Q --> K8S
  FAIL --> PG
  FAIL --> HOOK
  K8S --> CLUSTER
```

| Module | Owns | Must not |
| --- | --- | --- |
| `apps/api/src/database.ts` | `tryWithAdvisoryLock(lockKey, fn)` safe single-client checkout/unlock/destroy | Expose raw `pg.Pool` outside `Database`; hold open transactions across K8s HTTP calls |
| `apps/api/src/k8s.ts` | Paginated `listPods()`/`listPvcs()` scoped to workspace labels + `ws-<id>` names, `getPod()`, `startVersion` pod label, UID-preconditioned deletes, `PodAlreadyExistsError` on `createPod` `409` | Leak raw K8s API objects to callers; touch non-workspace resources (such as future prepared-copy PVCs) |
| `apps/api/src/reconciler.ts` | Non-blocking startup pass + 30 s self-rescheduling loop, `classifyPodFailure()` pure rules, 300 s `starting` timeout, fail-safe abort on list error, UID-safe orphan Pod/PVC reaping | Hold slot-scheduling logic; delete anything on K8s list error; delete PVCs of `failed`/`asleep`/`sleeping` workspaces; enqueue `workspace.cleanup` |
| `apps/api` workspace lifecycle (`workspaces` + `queue`) | `markWorkspaceFailed()` single CAS choke point, `OnWorkspaceFailed` dispatch, `POST /v1/workspaces/:idOrName/retry`, DB-guarded `workspace.cleanup`, backoff-protected `workspace.start` | Duplicate failure-transition SQL across callers; delete a PVC on `starting -> failed` |
| `apps/cli` | `sofa retry <workspace> [--json]` and optional `REASON` column (`"-"` when null) in `sofa ls` table | Alter `--tsv` columns (used by `agent-tmux`) or talk to K8s |

**Dependency direction:** `reconciler.ts` and `queue` both call `markWorkspaceFailed()` and `WorkspaceCluster`; neither `k8s.ts` nor `apps/cli` knows reconciler rules.

## Data Model & Interfaces

No database schema changes. `Workspace` (INF-57/INF-58) already stores `state`, `failureReason`, `agentState`, `waitingFor`, `tokenHash`, `sshHostPublicKey`, `version`, `lastActiveAt`, and `updatedAt`.

```mermaid
stateDiagram-v2
  queued --> starting: workspace.schedule
  starting --> running: POST /internal/report ready=true
  starting --> failed: start error or reconciler (OOM / fatal / missing >180s / pod >300s)
  running --> failed: reconciler (OOM / evicted / pod gone / workspace container exit)
  failed --> queued: POST /v1/workspaces/:idOrName/retry (PVC kept, lastActiveAt=now)
  failed --> archived: DELETE /v1/workspaces/:idOrName (Pod + PVC deleted)
```

### 1. Kubernetes Client & Advisory Lock Extensions (`apps/api/src/k8s.ts`, `database.ts`)

```ts
export class PodAlreadyExistsError extends Error {
  override readonly name = 'PodAlreadyExistsError';
  constructor(readonly podName: string) {
    super(`Pod ${podName} already exists`);
  }
}

export interface DeleteResourceOptions {
  timeoutMs?: number;
  uid?: string;
}

export interface ClusterContainerStatus {
  name: string;
  restartCount: number;
  waitingReason: string | null;
  waitingMessage: string | null;
  terminatedReason: string | null;
  terminatedExitCode: number | null;
  lastTerminatedReason: string | null;
  lastTerminatedExitCode: number | null;
}

export interface ClusterPod {
  uid: string;
  name: string;
  workspaceId: string;
  startVersion: number | null; // parsed from sofa.k-labs.io/start-version label
  phase: 'Pending' | 'Running' | 'Succeeded' | 'Failed' | 'Unknown';
  podIp: string | null;
  reason: string | null;
  message: string | null;
  createdAt: Date;
  deletionTimestamp: Date | null;
  initContainers: ClusterContainerStatus[];
  containers: ClusterContainerStatus[];
}

export interface ClusterPvc {
  uid: string;
  name: string;
  workspaceId: string;
  createdAt: Date;
  deletionTimestamp: Date | null;
}

export interface WorkspaceCluster {
  createPvc(/* existing */): Promise<void>; // 409 AlreadyExists -> idempotent success
  deletePvc(name: string, options?: DeleteResourceOptions): Promise<void>;
  createPod(/* existing; adds label sofa.k-labs.io/start-version */): Promise<void>; // 409 -> PodAlreadyExistsError
  deletePod(name: string, options?: DeleteResourceOptions): Promise<void>;
  getPod(name: string): Promise<ClusterPod | null>; // shared with INF-58
  listPods(): Promise<ClusterPod[]>;
  listPvcs(): Promise<ClusterPvc[]>;
}
```

- `listPods()` and `listPvcs()` query `SOFA_WORKSPACES_NAMESPACE` with `labelSelector=app.kubernetes.io/managed-by=sofa,sofa.k-labs.io/workspace-id&limit=500`, paginate via URL-encoded `continue=${encodeURIComponent(token)}` until exhausted, and retain only items where `workspaceId` is non-empty and `metadata.name === "ws-" + workspaceId`. Phase 2 prepared-copy resources are never matched or deleted.
- When `options?.uid` is supplied to `deletePod`/`deletePvc`, send JSON body `{ preconditions: { uid } }` (`Content-Type: application/json`) and treat both `404 NotFound` and `409 Conflict` (resource replaced by a newer UID) as idempotent no-ops.
- **`Database.tryWithAdvisoryLock(lockKey: number, fn: () => Promise<void>): Promise<boolean>`:** Checks out one `PoolClient` via `this.pool.connect()`, attaches a temporary `client.on('error', ...)` listener (prevents unhandled crash if Postgres restarts mid-reconcile), calls `SELECT pg_try_advisory_lock($1)` outside any transaction; if `false`, releases normally and returns `false`. Otherwise runs `await fn()`, unlocks via `SELECT pg_advisory_unlock($1)` in `finally`, and calls `client.release(true)` (destroy) if the client errored or unlock failed/returned `false`, else `client.release()`.

### 2. Unified Failure Transition & Alert Hook (`apps/api`)

```ts
export interface WorkspaceFailedEvent {
  workspaceId: string;
  workspaceName: string;
  projectName: string;
  failureReason: string;
  occurredAt: Date;
}

export type OnWorkspaceFailed = (event: WorkspaceFailedEvent) => Promise<void> | void;
```

- **`markWorkspaceFailed(database, { id, version, state }, failureReason, onWorkspaceFailed)`** (`apps/api/src/workspace-store.ts`)**:**
  1. Sanitizes `failureReason` to a single line (collapsing `\r`/`\n`/`\t` to spaces, trimming, capping at `500` chars).
  2. Atomically executes `UPDATE "Workspace" SET state = 'failed', "failureReason" = $1, "tokenHash" = NULL, "sshHostPublicKey" = NULL, "agentState" = 'idle', "waitingFor" = NULL, version = version + 1 WHERE id = $2 AND state = $3 AND version = $4` and fetches `workspaceName` + `projectName` for the event (narrow caller signature; `sshHostPublicKey = NULL` applied once INF-58 adds the column).
  3. Returns `false` if 0 rows matched (concurrent `DELETE`, `retry`, or reconcile already transitioned it — preventing duplicate alerts).
  4. On transition, invokes `onWorkspaceFailed(event)` inside `try/catch` (logging hook errors without failing the caller). The default hook logs via `apps/api/src/log.ts` (`log.error('Workspace failed', { workspaceId, workspaceName, projectName, failureReason })`, never prompts or secrets).

### 3. Reconciler Rules & Execution (`apps/api/src/reconciler.ts`)

**Startup, loop & shutdown (`apps/api/src/main.ts`):**
- Startup order: `database` ready -> `await boss.start()` -> `startReconciler()` (fires initial `reconcileOnce()` asynchronously without blocking `/readyz`, catching and logging any DB/K8s error so the 30 s timer never dies).
- Loop: schedules next run **30 s after the previous run finishes** (`setTimeout`, never overlapping), wrapped in `database.tryWithAdvisoryLock(RECONCILE_LOCK_KEY, ...)`.
- Shutdown (`SIGTERM`/`SIGINT`): close 3 HTTP servers -> `await reconciler.stop()` (cancels timer, flips an `aborted` flag so an in-flight pass stops starting new orphan deletes and finishes well inside K8s's 30 s grace period) -> `await boss.stop()` -> `await database.close()`.

**Snapshot ordering (eliminates false orphan deletion):**
1. Record `listStartedAt = now()`.
2. Call `Promise.all([cluster.listPods(), cluster.listPvcs()])`. **Fail safe:** on any error or timeout (including `410 ResourceExpired`), log and return immediately without touching Postgres or Kubernetes.
3. Load `Workspace` rows (`id`, `state`, `version`, `updatedAt`) from Postgres **after** listing K8s.
4. For each `starting` or `running` workspace, match its Pod:
   - **Pod generation guard (prevents stale dead pods from killing retried workspaces):** If a Pod exists and `pod.startVersion !== null` does not match the current attempt (`starting`: `pod.startVersion !== workspace.version`; `running`: `pod.startVersion !== workspace.version - 1`), treat that Pod as a **stale orphan** (delete with `{ uid: pod.uid }`), NOT as a failure of the current workspace attempt!
   - Otherwise classify the matching Pod via `classifyPodFailure(pod, workspace.state)` (below) or apply missing-pod / timeout rules.
5. Reap orphan Pods and PVCs according to the ownership matrix (below), skipping resources with `deletionTimestamp != null` and passing `{ uid: resource.uid }` on every delete. Check `aborted` before each delete.
6. If any workspace transitioned to `failed`, enqueue one `workspace.schedule` tick.

**Pod failure classification (`classifyPodFailure(pod, state)` — checked in priority order):**

| Priority | Condition | States | `failureReason` |
| --- | --- | --- | --- |
| 0 | `state === "starting" && pod.deletionTimestamp != null` | `starting` | `null` *(stale pod terminating during retry; only the start timeout below can fail it)* |
| 1 | Any init, `workspace`, or service container has `terminatedReason === "OOMKilled"` or `lastTerminatedReason === "OOMKilled"` | `starting`, `running` | `"Out of memory (container: <name>)"` |
| 2 | `pod.phase === "Failed"` | `starting`, `running` | If `reason === "Evicted"`: `"Pod evicted: <message>"` (or `"Pod evicted"`); else `"Pod failed (<reason ?? "Failed">)"` + optional `": <message>"` |
| 3 | `pod.phase === "Succeeded"` | `starting`, `running` | `"Pod exited unexpectedly"` |
| 4 | `pod.deletionTimestamp != null` | `running` only | `"Pod was deleted"` |
| 5 | `init-workspace` or `workspace` has `waitingReason === "CrashLoopBackOff"` | `starting`, `running` | `"Container <name> crashed repeatedly (CrashLoopBackOff)"` |
| 6 | Any init, `workspace`, or service container has `waitingReason` in `ImagePullBackOff \| InvalidImageName \| CreateContainerConfigError \| CreateContainerError \| RunContainerError` *(not transient `ErrImagePull`)* | `starting` only | `"Container <name> failed to start (<reason>)"` |
| 7 | `init-workspace` has `(terminatedExitCode != null && terminatedExitCode !== 0) \|\| (lastTerminatedExitCode != null && lastTerminatedExitCode !== 0)` | `starting`, `running` | `"Container init-workspace failed (exit code <code>)"` |
| 8 | `workspace` container has `terminatedReason != null \|\| lastTerminatedReason != null \|\| restartCount > 0` | `starting`, `running` | `"Workspace container exited (<reason ?? "unknown">, exit code <code ?? "unknown">)"` *(catches `boot.ts`/`sofa-agent` crashes and hard server reboots)* |
| — | Everything else (including non-OOM service container restarts) | `starting`, `running` | `null` (healthy / booting) |

**Missing-pod & single 300 s start-timeout checks:**
- `running`, no matching Pod, and `workspace.updatedAt < listStartedAt - 5_000`: fail with `"Pod disappeared"`.
- `starting`, no matching Pod, and `now - workspace.updatedAt > 180_000` (180 s > `pg-boss` `expireInSeconds: 60` + `superviseIntervalSeconds: 60` + retry backoff, avoiding false failures during legitimate crash-retry): fail with `"Workspace pod was not created"`.
- `starting`, matching Pod exists, and **`now - pod.createdAt > 300_000`** (uses immutable K8s `pod.createdAt`, not mutable `workspace.updatedAt`; replaces INF-57's separate `workspace.start-timeout` queue): fail with `"Workspace did not become ready within 5 minutes"`. For a Pod that is terminating, count from `pod.deletionTimestamp` instead, so that one that never stops does not hold its slot forever.

**Cluster resource ownership matrix:**

| DB State | Pod `ws-<id>` | PVC `ws-<id>` |
| --- | --- | --- |
| `starting`, `running`, `sleeping` | Keep matching `startVersion` *(delete stale `startVersion` pods with `uid`; delete Pod with `uid` after transitioning to `failed`)* | Keep |
| `queued`, `asleep`, `failed` | **Delete** (with `uid`) | Keep *(for retry / wake)* |
| `archived`, `proposed` | **Delete** (with `uid`) | **Delete** (with `uid`) |
| *(no DB row)* | **Delete** (with `uid`) if `age(createdAt) >= 60 s` | **Delete** (with `uid`) if `age(createdAt) >= 60 s` |

When the reconciler marks a workspace `failed`, it attempts `cluster.deletePod(name, { timeoutMs: 2_000, uid: pod.uid })` inline if it listed a pod for it (never deleting the PVC and **never** enqueueing `workspace.cleanup` — inline delete failures are simply retried on the next 30 s pass with UID safety).

### 4. Retry API, Queue Safety & CLI

```mermaid
sequenceDiagram
  participant CLI as sofa retry <ws>
  participant API as sofa-api (:8081)
  participant PG as Postgres (Workspace + pgboss)
  participant K8S as K8s API (sofa-workspaces)

  CLI->>API: POST /v1/workspaces/<ws>/retry
  API->>PG: Check !settings.paused & !project.paused;<br/>UPDATE failed -> queued, failureReason=NULL, lastActiveAt=now, version+1
  API->>PG: send workspace.schedule
  API-->>CLI: 200 Workspace (state: queued)

  PG->>API: workspace.schedule -> workspace.start
  API->>K8S: createPvc (409 AlreadyExists -> reuse existing PVC!)
  API->>K8S: createPod (label start-version=expectedVersion)
  alt Old dead pod still terminating (409)
    K8S-->>API: PodAlreadyExistsError
    API->>K8S: deletePod(id) & throw retryable error
    PG->>API: pg-boss retries with backoff (5s, 10s, 20s, 40s) -> createPod 201
  else Created (201)
    K8S-->>API: Pod boots -> boot.ts sees existing .git (preserves uncommitted files)
  end
```

- **`POST /v1/workspaces/:idOrName/retry` (private `:8081`, behind CLI version gate):**
  - Adds `'WORKSPACE_NOT_FAILED'` to `apps/api`'s `ApiErrorCode` union.
  - Resolves workspace by UUID or `name` (`404 NOT_FOUND` if missing).
  - Rejects with `409 WORKSPACE_NOT_FAILED` if not `failed`, then with `409 SOFA_PAUSED` or `409 PROJECT_PAUSED` if paused.
  - Atomically updates `WHERE id = $1 AND state = 'failed' AND version = $2` -> `state = 'queued'`, `failureReason = null`, `agentState = 'idle'`, `waitingFor = null`, `tokenHash = null`, `sshHostPublicKey = null`, `lastActiveAt = now()`, `version = version + 1`. Returns `409 WORKSPACE_NOT_FAILED` if not `failed`.
  - Also update `POST /internal/report` to refresh `lastActiveAt = now()` on `starting -> running` so retried workspaces never appear stale to Phase 2 idle sleep.
  - Sends `workspace.schedule` and returns `200` `Workspace`.
- **Queue crash-safety refinements (3 queues total: `workspace.schedule`, `workspace.start`, `workspace.cleanup`):**
  - Retire `workspace.start-timeout` (reconciler owns the 300 s `starting` timeout via immutable `pod.createdAt`).
  - `workspace.start`: use `<id>:<version>` as `singletonKey`, so that a job of the failed start that still waits to retry does not hold back the retried one; configure `expireInSeconds: 60`, `retryLimit: 4`, `retryDelay: 5`, `retryBackoff: true` (~75 s total retry window, safely outlasting K8s's 30 s pod termination grace period), and `boss.work(..., { includeMetadata: true })` so retry exhaustion (`job.retryCount >= job.retryLimit`) is detected accurately. If `createPod` throws `PodAlreadyExistsError`, read the pod, then stop if this attempt's token is no longer that of the `starting` version (in this order, as a newer attempt changes the token before it creates its pod); otherwise delete the pod with its `uid` unless its `startVersion` is later, and rethrow for backoff retry. On terminal failure (non-retryable or retries exhausted), call `markWorkspaceFailed()`, delete **only** the Pod (never the PVC), and send `workspace.schedule`.
  - `workspace.cleanup`: re-read current DB state before deleting anything — delete the Pod only if absent or `state NOT IN ('starting', 'running', 'sleeping')`, and delete the PVC only if absent or `state IN ('archived', 'proposed')`.
- **CLI (`apps/cli`):**
  - `sofa retry <workspace> [--json]`: calls `POST /v1/workspaces/${encodeURIComponent(workspace)}/retry`, prints `"Retrying workspace <name> (state: queued)"` (or raw JSON with `--json`).
  - `sofa ls`: unchanged `--tsv` and `--json`; human table appends a `REASON` column (`"-"` when `failureReason === null`) only when at least one returned workspace has `failureReason != null`.

## Key Decisions & Assumed Defaults

**Decisions:**
- **In-process 30 s `setTimeout` loop + `Database.tryWithAdvisoryLock()` over `pg-boss` cron:** Runs immediately on startup, never overlaps slow passes, produces zero idle WAL churn, safely manages a single checked-out `PoolClient` (preventing pool lock leaks or crashes on Postgres restart), and exposes `reconcileOnce()` for deterministic Vitest tests.
- **Single owner of the 300 s `starting` timeout (reconciler via immutable `pod.createdAt`) over dual `workspace.start-timeout` queue + fallback:** Removes a 4th queue and avoids mutable `workspace.updatedAt` resets during `starting`.
- **Pod `sofa.k-labs.io/start-version` label + K8s `DeleteOptions.preconditions.uid` on reconciler deletes:** Eliminates stale-pod retry races and TOCTOU name-based deletes so a reconciler pass can never fail or kill a freshly retried pod.
- **Keep `PVC/ws-<id>` for all `failed` workspaces (including `starting -> failed`):** Makes `archived` (`sofa rm`) the sole trigger for workspace PVC deletion so a failed retry never wipes uncommitted work.
- **Scope `listPods()`/`listPvcs()` by `sofa.k-labs.io/workspace-id` label AND `ws-<id>` name:** Protects future Phase 2 prepared-copy resources from ever being treated as workspace orphans.
- **Reset `agentState = 'idle'`, `waitingFor = null`, `tokenHash = null`, `sshHostPublicKey = null` in `markWorkspaceFailed()`:** Prevents stale `waiting`/`working` UI badges and stale SSH keys after crashes.

**Assumed defaults:**
- **Reconcile interval:** `30 s` (`SOFA_RECONCILE_INTERVAL_MS`).
- **Grace windows:** `5 s` `running` recency guard, `180 s` `starting` missing-pod grace, `300 s` `starting` pod timeout (`pod.deletionTimestamp ?? pod.createdAt`), `60 s` unknown-resource orphan age, `60 s` `workspace.start` `expireInSeconds`, and `retryLimit: 4` / `retryDelay: 5` / `retryBackoff: true`.
- **`POST /v1/workspaces/:idOrName/retry` respects `Settings.paused` and `Project.paused`:** Returns `409` when paused, matching `POST /v1/workspaces`.

## Acceptance Criteria (Test Gate)

**Automated checks & Vitest + Postgres 18 tests (`nat-e/sofa`):**
- [ ] `pnpm check` and `pnpm test` pass cleanly.
- [ ] **Advisory lock (`Database.tryWithAdvisoryLock` on Postgres 18):** proves mutual exclusion across concurrent calls on the same pool, clean release on normal return and thrown error, and no leaked locks.
- [ ] **Pod crash detection (`reconcileOnce` + fake `WorkspaceCluster`):**
  - `running` workspace with `OOMKilled` on `workspace` or any service container (`terminated` or `lastTerminated`), `Evicted`/`Failed` pod, `deletionTimestamp`, missing pod (past 5 s recency guard), or non-OOM `workspace` container restart (`restartCount > 0`, including null `reason`/`exitCode`) transitions to `failed` with sanitized single-line `failureReason`, clears `tokenHash`/`sshHostPublicKey`/`waitingFor`, resets `agentState = 'idle'`, deletes Pod with `uid`, **keeps PVC**, fires `OnWorkspaceFailed` once, and enqueues `workspace.schedule` (starting a queued 5th `large` workspace).
  - Non-OOM service container restart stays `running`; transient `ErrImagePull` stays `starting`; `ImagePullBackOff`/`CreateContainerConfigError`/`init-workspace` exit != 0 (`terminated` or `lastTerminated`) fail immediately; `starting` pod older than 300 s (`pod.createdAt`) fails; `starting` with no pod fails past 180 s.
- [ ] **Race safety, orphan reaping & fail-safety:**
  - `running` missing-pod within 5 s guard stays `running`; unknown Pod/PVC `< 60 s` old is kept; stale dead pod from an earlier `startVersion` (or terminating pod in `starting`) during `retry` does NOT re-fail the retried workspace; `deletePod` with mismatched `uid` (`409`) does not kill a newer pod; `starting -> failed` keeps the PVC and clears `tokenHash` + `sshHostPublicKey`.
  - Orphan Pods for `archived`/`failed`/`asleep`/`queued`/`proposed`/unknown (`>= 60 s`) are deleted with `uid`; PVCs are deleted ONLY for `archived`/`proposed`/unknown (`>= 60 s`); non-workspace resources without `sofa.k-labs.io/workspace-id` or non-`ws-<id>` name are untouched.
  - K8s list error (`500`/`410`) aborts cleanly with zero DB or K8s mutations; `OnWorkspaceFailed` throwing never blocks slot release or orphan cleanup.
  - Simulated `sofa-api` restart mid-start and mid-delete recovers cleanly on startup reconcile without stranded slots or orphan resources.
- [ ] **Retry & CLI:**
  - `POST /v1/workspaces/:idOrName/retry` transitions `failed -> queued`, refreshes `lastActiveAt`, clears `failureReason`/`sshHostPublicKey`, returns `409` on non-`failed` or paused Sofa/project; `PodAlreadyExistsError` deletes the stale pod and succeeds on backoff retry reusing the existing PVC; delayed `workspace.cleanup` after retry does NOT delete the active Pod or PVC.
  - `sofa retry <workspace> [--json]` works; `sofa ls` shows `REASON` (`"-"` for null) when any workspace has `failureReason` and preserves the 7-column `--tsv` output.

**Live end-to-end verification on `klabs-kflix-2770800`:**
- [ ] **OOM & pod kill recovery:** Triggering an OOM that terminates container PID 1 (verifying K8s 1.35 pod-level `OOMKilled` reporting on `kflix`) and separately `kubectl delete pod ws-<id>` transitions each to `failed` within ~30 s, revokes its token (`401`), deletes the dead Pod, frees its slot for a queued workspace, and logs `workspace.failed`.
- [ ] **Retry preserves uncommitted work:** Creating an uncommitted file in a running workspace, killing its pod, and running `sofa retry <workspace>` brings it back to `running` with the uncommitted file intact.
- [ ] **Control-plane restart recovery:** Restarting `sofa-api` mid-start and mid-delete leaves zero stuck `starting` workspaces and zero orphan Pods or PVCs after startup reconcile.

**High-risk areas (human diff check required):** `Database.tryWithAdvisoryLock` client lifecycle, reconciler PVC deletion conditions and UID preconditions, K8s-before-DB snapshot ordering and fail-safe abort, `workspace.cleanup` DB-state re-check, and `workspace.start` `PodAlreadyExistsError` backoff handling.
