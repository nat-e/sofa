# Start and stop a workspace with its services

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-57](https://linear.app/kotor/issue/INF-57/start-and-stop-a-workspace-with-its-services)

## Goal & Outcome

Start a workspace for any project on its own branch with its declared services running alongside it on `localhost`, see its live state from `sofa ls`, and remove it cleanly without leaving a pod, volume, quota, or valid token behind. Workspace pods run untrusted code in user namespaces under `restricted` PodSecurity and a default-deny Cilium policy so they cannot escape disk quotas or reach the cluster, production apps, or other workspaces.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Prisma 8 schema & migration (`apps/api`):** `Workspace` and `WorkspaceBranch` tables, domain enums (`WorkspaceKind`, `WorkspaceState`, `AgentState`), `Workspace.projectId` foreign key (`onDelete: Restrict`), and making `ServiceMount.folder` nullable (`String?`) so services can declare ephemeral writable runtime directories (such as `/run` or `/var/run/postgresql`) generically.
  - **Shared contract (`packages/contract`):** workspace Zod 4 schemas, internal report payload schema, nullable `ServiceMount.folder` (`.nullable().default(null)`), and `MIN_CLI_VERSION` bumped to `"0.2.0"` for the nullable `folder` response change.
  - **Control plane (`apps/api`):** private `/v1/workspaces` routes (`GET`, `POST`, `GET /:idOrName`, `DELETE /:idOrName`), `DELETE /v1/projects/:name` (rejecting with `409 PROJECT_HAS_WORKSPACES` when any workspace references the project), internal `:8082` bearer-authenticated `POST /internal/report`, `pg-boss` (`12.43.0`) background worker on the `pgboss` schema with split DB-only slot allocation (`workspace.schedule`), crash-safe K8s provisioning (`workspace.start`), start timeout (`workspace.start-timeout`), and retryable cleanup (`workspace.cleanup`), plus a lightweight typed Kubernetes client (`apps/api/src/k8s.ts`).
  - **Pod runtime (`packages/pod`):** Node 26 boot script (`boot.ts`, zero shell interpolation), `sofa-agent` (persistent Unix socket IPC, tab urgency aggregation, reporting to `:8082/internal/report`), and `pi-bridge` Pi extension (TUI-only guard, Pi lifecycle + `pi.events` subagent channels, project instructions injection).
  - **Workspace image (`images/workspace`):** public `ghcr.io/nat-e/sofa-workspace` image (`debian:trixie-slim`, non-root UID `1000`, `tini`, `tmux`, `git`, `gh`, `mise`, `chezmoi`, `python3`, `postgresql-client`, Chromium Linux runtime libs, Node 26, `packages/pod`, and `@earendil-works/pi-coding-agent` as the last layer) plus CI build/publish.
  - **CLI (`apps/cli`):** `sofa new <project> [brief...] [--name <name>] [--json]`, `sofa ls [--all] [--tsv] [--json]`, and `sofa rm <workspace> [--json]`.
- **In scope (`nat-e/klabs`):**
  - `terraform/catalog/modules/cluster/kflix_server.tf`: set `user.max_user_namespaces = "1024"` in the existing `SysctlConfig` on `klabs-kflix-2770800` so `hostUsers: false` pods run (blocks the XFS `chproj 0` quota escape verified in INF-55).
  - `k8s/apps/sofa-workspaces.yaml` + `k8s/components/sofa-workspaces/`: `Namespace/sofa-workspaces` (`restricted` PSS), least-privilege `Role`/`RoleBinding` for `sofa-api` (`pods` and `persistentvolumeclaims` only), and strict `CiliumNetworkPolicy` on all workspace pods.
  - `k8s/components/sofa/`: dedicated `ServiceAccount/sofa-api`, updated `Deployment/sofa-api` (`automountServiceAccountToken: true` + workspace env vars), and updated `CiliumNetworkPolicy/sofa-api` (ingress from `sofa-workspaces` to `:8082`, egress to `kube-apiserver`).
- **Out of scope:**
  - Mosh/SSH gateway container, `sofa attach`, `agent-tmux` integration, and offline cache (INF-58).
  - Model subscription logins, OAuth refresh, and `auth.json` token sync (INF-59).
  - GitHub App installation tokens and git credential helper for private repo pushes (INF-60; INF-57 clones public repos over HTTPS).
  - Cluster reconciler loop, OOM/pod-loss detection, and crash recovery (INF-63).
  - Prepared copies, sleep/wake, previews, backups (Phase 2), desks/schedules/Outpost (Phase 3), and webhooks/triage (Phase 4).

## Architecture & Boundaries

```mermaid
flowchart LR
  CLI["sofa CLI\nnew / ls / rm"] -->|"Tailscale HTTPS"| GW["sofa-gateway\n(ns: sofa)"]
  GW -->|"HTTP :8081"| API["sofa-api (ns: sofa)\nHono + pg-boss + k8s client"]
  API --> PG[("kflix Postgres\npublic + pgboss")]
  API -->|"K8s API\nRole: pods, pvcs"| K8S["Kubernetes API"]

  subgraph ns_ws ["Namespace: sofa-workspaces (restricted PSS, hostUsers: false)"]
    subgraph pod ["Pod ws-<id> (Priority: sofa-workspace, pod limit 1Gi / 8Gi)"]
      INIT["init-workspace\n(mkdir PVC + chmod 00755 /runtime)"]
      WS["workspace\nboot.ts -> tmux(pi, dev)\npi-bridge =(unix sock)=> sofa-agent"]
      SVC["service containers\n(0..N, localhost)"]
    end
    PVC[("PVC ws-<id>\nSC: sofa-workspace\nXFS prjquota")]
  end

  K8S -.->|"create / delete"| pod
  K8S -.->|"create / delete"| PVC
  pod --> PVC
  WS -->|"POST :8082/internal/report\nBearer token"| API
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `sofa/packages/contract` | Workspace & report Zod 4 schemas, nullable `ServiceMount.folder` | Import Node/HTTP/Prisma/K8s code |
| `sofa/apps/api` (`workspaces`, `k8s`, `queue`, `internal-app`) | Workspace lifecycle, slot accounting, token hashing/auth, `pg-boss` worker, Pod/PVC manifest assembly & K8s REST calls | Know what any project service is; persist or log plaintext tokens/Pod specs; execute repo code |
| `sofa/packages/pod` (`boot`, `sofa-agent`, `pi-bridge`) | Argv-safe workspace boot, persistent Unix-socket IPC, tab urgency aggregation, reporting state to `:8082/internal/report`, project instructions injection | Contain scheduling/slot rules; let `pi-bridge` call the control plane directly; interpolate untrusted strings into shell commands |
| `sofa/images/workspace` | Base dev container image (`debian:trixie-slim`, Node 26, Pi as final layer) | Embed secrets or project-specific logic |
| `sofa/apps/cli` | `sofa new`, `sofa ls`, `sofa rm` argument parsing and table/TSV/JSON formatting | Talk to Kubernetes directly |
| `klabs/k8s/components/sofa-workspaces` | `Namespace/sofa-workspaces`, `sofa-api` namespaced `Role`/`RoleBinding`, workspace `CiliumNetworkPolicy` | Grant cluster-wide rights, secret read rights, or private-network egress; host any non-workspace-dev Secrets |
| `klabs/k8s/components/sofa` | `ServiceAccount/sofa-api`, `sofa-api` workspace env vars, `:8082` ingress & `kube-apiserver` egress rules | Mount SA token on `sofa-gateway` |
| `klabs/terraform/.../kflix_server.tf` | `user.max_user_namespaces` sysctl on `kflix` only | Enable user namespaces on CX33 or reboot `kflix` |

**Dependency direction:** `apps/api`, `apps/cli`, and `packages/pod` depend on `packages/contract`; none depend on each other. Inside a pod, `pi-bridge` talks only to `sofa-agent` over `/tmp/sofa-agent.sock`, and only `sofa-agent` talks to `sofa-api-internal:8082`.

**Workspace PVC layout:** Every workspace PVC mounts at `/workspace`. Repos live at `/workspace/repos/<repo.name>` (so Watch Club's `/media` mount uses `folder: repos/watch_club/tmp/catalog`), home lives at `/workspace/home`, and persistent service data lives at `/workspace/services/<service.name>`.

## Data Model & Interfaces

### 1. Prisma 8 Contract (`apps/api/src/prisma/contract.prisma`)

```mermaid
erDiagram
  Project ||--o{ Workspace : has
  Workspace ||--o{ WorkspaceBranch : "works on"

  Workspace {
    uuid id PK
    uuid projectId FK
    string name UK
    WorkspaceKind kind
    WorkspaceState state
    AgentState agentState
    string waitingFor "nullable"
    string prompt "nullable"
    int version
    string tokenHash "nullable UK"
    string previewToken UK
    string failureReason "nullable"
    datetime lastActiveAt
    datetime createdAt
    datetime updatedAt
  }
  WorkspaceBranch {
    uuid id PK
    uuid workspaceId FK
    string repo
    string branch
  }
```

```mermaid
stateDiagram-v2
  [*] --> queued: POST /v1/workspaces
  queued --> starting: slot free (workspace.schedule)
  starting --> running: POST /internal/report ready=true
  starting --> failed: K8s error or 300s start timeout
  queued --> archived: DELETE
  starting --> archived: DELETE
  running --> archived: DELETE
  failed --> archived: DELETE
  archived --> [*]
```

Schema additions (plus altering `ServiceMount.folder` from `String` to `String?`; all enums use `@@type("pg/text@1")`):

```prisma
enum WorkspaceKind {
  @@type("pg/text@1")
  task
  desk
  triage
  job
}

enum WorkspaceState {
  @@type("pg/text@1")
  queued
  proposed
  starting
  running
  sleeping
  asleep
  failed
  archived
}

enum AgentState {
  @@type("pg/text@1")
  idle
  working
  background
  waiting
  done
  error
}

model Workspace {
  id            Uuid               @id @onCreate(uuid(7))
  projectId     Uuid
  project       Project            @relation(fields: [projectId], references: [id], onDelete: Restrict)
  name          String             @unique
  kind          WorkspaceKind      @default(task)
  state         WorkspaceState     @default(queued)
  agentState    AgentState         @default(idle)
  waitingFor    String?
  prompt        String?
  version       Int                @default(1)
  tokenHash     String?            @unique
  previewToken  String             @unique
  failureReason String?
  lastActiveAt  DateTime
  createdAt     temporal.CreatedAt
  updatedAt     temporal.UpdatedAt

  branches WorkspaceBranch[]

  @@index([projectId])
  @@index([state, createdAt])
  @@check(expression: sql`version >= 1`, name: "workspace_version_positive")
}

model WorkspaceBranch {
  id          Uuid      @id @onCreate(uuid(7))
  workspaceId Uuid
  workspace   Workspace @relation(fields: [workspaceId], references: [id], onDelete: Cascade)
  repo        String
  branch      String

  @@unique([workspaceId, repo])
  @@index([workspaceId])
}
```

- `pg-boss` (`12.43.0`) owns its own `pgboss` schema in the `sofa` database (separate from Prisma's `public` schema, so `prisma db verify` sees zero drift).
- `ServiceMount.folder` becomes nullable (`String?`): non-null mounts a persistent workspace PVC subpath (`subPath: folder`); `null` mounts a pod-scoped ephemeral `emptyDir` subpath created `00755` owned by UID `1000:1000`. Watch Club declares `{ path: /var/run/postgresql }` on `db` and `{ path: /run }` on `radarr`/`sonarr`.

### 2. Shared Contract (`packages/contract`)

- `MIN_CLI_VERSION` bumps to `"0.2.0"` (and `apps/cli/package.json` version to `"0.2.0"`) because `ProjectSchema` changes `services[].mounts[].folder` from `string` to `string | null`.
- `ServiceMountConfigSchema`: `{ path: ServiceMountPathSchema, folder: ServiceMountFolderSchema.nullable().default(null) }` (matching all other nullable fields in `ProjectConfigSchema` so `formatProjectYaml(apiProject)` stays type-compatible and omits `folder` when `null`).
- `WorkspaceNameSchema`: `/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/` (1–30 chars so future `<name>-<32-char-token>` preview labels stay `<= 63` chars).
- `CreateWorkspaceRequestSchema` (`z.strictObject`): `{ project: ProjectNameSchema, name: WorkspaceNameSchema.optional(), prompt: z.string().trim().min(1).max(32_768).optional() }` (INF-57 creates `kind: "task"`).
- `WorkspaceBranchSchema`: `{ repo: string, branch: string }`.
- `WorkspaceSchema` (`z.object`, forward-compatible): `{ id, name, project, size, kind, state, agentState, waitingFor, prompt, failureReason, branches, lastActiveAt, createdAt, updatedAt }` where `project` is `Project.name` and `size` is `Project.size` (`tokenHash` and `previewToken` are never returned by workspace endpoints in INF-57).
- `MAX_WAITING_FOR_LENGTH = 200`, exported as `@sofa/contract/limits` so that `pi-bridge` does not bundle Zod.
- `HealthResponseSchema`: `{ ok: false, database: 'ok' }` while the API still starts its jobs.
- `WorkspaceListResponseSchema`: `{ workspaces: Workspace[] }`.
- `WorkspaceReportSchema` (`z.strictObject`): `{ ready: z.boolean().optional(), agentState: AgentStateSchema, waitingFor: z.string().trim().min(1).max(MAX_WAITING_FOR_LENGTH).nullable().optional(), activity: z.boolean().optional() }`. Refuses control characters in `waitingFor`, as a terminal would obey its escape sequences.

### 3. Control Plane API, Queue & Kubernetes Runtime (`apps/api`)

**Private listener (`:8081`, under `/v1/*` behind CLI version gate):**
`ApiErrorCode` adds `'SOFA_PAUSED'`, `'PROJECT_PAUSED'`, `'WORKSPACE_ALREADY_EXISTS'`, `'PROJECT_HAS_WORKSPACES'`, and `'UNAUTHORIZED'`.

| Method & Path | Request | Success | Error codes |
| --- | --- | --- | --- |
| `GET /v1/workspaces` | `?includeArchived=true` (default `false`) | `200` `WorkspaceListResponse` (ordered by `createdAt DESC`) | `426`, `503` |
| `POST /v1/workspaces` | `CreateWorkspaceRequest` JSON | `201` `Workspace` + `Location` | `400 VALIDATION_ERROR`, `404 NOT_FOUND`, `409 SOFA_PAUSED \| PROJECT_PAUSED \| WORKSPACE_ALREADY_EXISTS`, `426`, `503` |
| `GET /v1/workspaces/:idOrName` | — | `200` `Workspace` | `404 NOT_FOUND`, `426`, `503` |
| `DELETE /v1/workspaces/:idOrName` | — | `200` `Workspace` (`state: "archived"`) | `404 NOT_FOUND`, `426`, `503` |
| `DELETE /v1/projects/:name` | — | `204` No Content | `404 NOT_FOUND`, `409 PROJECT_HAS_WORKSPACES` (`23001`, which Postgres 18 raises for `RESTRICT`), `426`, `503` |

- **Name & branch assignment on `POST /v1/workspaces`:**
  - If `name` is omitted, derive a slug from `prompt` (or `<project>`): lowercase, replace non-`[a-z0-9]` (including `_`) with `-`, collapse repeats, strip leading/trailing `-`, truncate to 24 chars, strip trailing `-` again, fallback to `"ws"`. If taken, append `-<4-char-hex>` (retrying on `23505`).
  - For each project `Repo` (ordered by `position`): `branch = repo.access === 'read' ? repo.defaultBranch : 'sofa/' + workspace.name`.
  - Generate `previewToken = randomBytes(16).toString('hex')` (128-bit). Insert `Workspace` (`state: 'queued'`) + `WorkspaceBranch` rows in one transaction, then send `workspace.schedule`.
- **Removal on `DELETE /v1/workspaces/:idOrName`:**
  - Lookup by UUID (if valid UUID format) or `name`. If already `archived`, return `200` idempotently.
  - In a transaction: set `state = 'archived'`, `tokenHash = null`, `version = version + 1` (immediately invalidating the pod's bearer token).
  - Attempt inline delete of `Pod/ws-<id>` and `PVC/ws-<id>` with a tight **2 s** timeout each (`404` ignored). On timeout or transient K8s error, enqueue retryable `workspace.cleanup` (`singletonKey: id`). Always send `workspace.schedule` to fill the freed slot.

**Internal listener (`:8082`, workspace pods only):**
- **Bearer auth middleware:** requires `Authorization: Bearer <token>`, computes `sha256(token)` hex, loads matching `Workspace` by `tokenHash`, verifies hash with `crypto.timingSafeEqual`, and **allowlists** only `state IN ('starting', 'running', 'sleeping')` (all other states or missing/unknown tokens return `401 UNAUTHORIZED`).
- **`POST /internal/report`:** validates `WorkspaceReportSchema`, sets `waitingFor = agentState === 'waiting' ? (report.waitingFor ?? null) : null`, updates `agentState` and `lastActiveAt = now()` when `activity === true` or `agentState` changed, and if `ready === true && workspace.state === 'starting'` atomically updates `WHERE id = $1 AND state = 'starting' AND version = $2` to `state = 'running'` (`version + 1`). Returns `200 { ok: true }`.

**Queue & crash-safe slot scheduling (`pg-boss@12.43.0`, `schema: 'pgboss'`):**
- Started in `apps/api/src/main.ts` after `Database` connects, sending one initial `workspace.schedule` tick on startup. `GET /readyz` answers `503` until the queues and workers are registered. On `SIGTERM`/`SIGINT`: close all 3 HTTP servers **first**, then `boss.stop()`, then `database.close()`.
- Four queues with explicit `pg-boss` v12 policies:
  1. `workspace.schedule` (`policy: 'stately'`, `singletonKey: 'tick'`, `localConcurrency: 1`, also sent every minute by a `pg-boss` schedule, for a raised limit or an ended pause — `stately` allows 1 active + 1 queued `'tick'`, so a `DELETE` during an active tick never drops its wake signal): **DB-only, fast**. Loops under `pg_advisory_xact_lock`, reads `getOrCreateSettings()`, checks `!settings.paused`, counts active slots (`state IN ('starting', 'running', 'sleeping')`) globally for `large` (`< settings.maxLargeWorkspaces`) and per project (`< project.maxWorkspaces` when non-null), picks the oldest eligible `queued` workspace (so a `small` workspace starts even when `large` slots are full at 4/4), transitions `queued -> starting` (`version + 1`), and atomically enqueues `workspace.start` (`{ workspaceId, expectedVersion }`) and delayed `workspace.start-timeout` (`startAfter: 300`) inside the same Postgres transaction.
  2. `workspace.start` (`policy: 'exclusive'`, `singletonKey: workspaceId`, `retryLimit: 4`, `retryDelay: 5`, `retryBackoff: true`, `expireInSeconds: 60`: at least 75 s of retries, more than the 30 s a pod can take to stop): loads workspace (exits cleanly if `state !== 'starting' || version !== expectedVersion`). Rotates to a fresh 256-bit bearer token (`tokenHash = sha256(token)`), which revokes that of any earlier attempt. Calls `cluster.createPvc` + `cluster.createPod` with plaintext token in memory only (never logged). If the pod of an earlier attempt exists (`PodAlreadyExistsError`), deletes it gracefully and rethrows, so that a retry creates the new pod once the old one has stopped: two pods never share the volume. Re-checks DB state after `createPod`: if archived mid-start, deletes Pod + PVC immediately. On non-retryable error (or retries exhausted), updates `WHERE id = $1 AND state = 'starting' AND version = $2` to `state = 'failed'`, `failureReason`, `tokenHash = null`, `version + 1`, cleans up Pod/PVC, and triggers `workspace.schedule`.
  3. `workspace.start-timeout` (`policy: 'exclusive'`, `singletonKey: workspaceId`, `startAfter: 300`): if workspace is still `state === 'starting' && version === expectedVersion`, transitions to `failed` (`failureReason: 'Workspace did not become ready within 5 minutes'`), clears `tokenHash`, deletes Pod + PVC (or enqueues `workspace.cleanup`), and triggers `workspace.schedule`.
  4. `workspace.cleanup` (`policy: 'stately'`, so that a deletion requested during another one is not dropped, `singletonKey: workspaceId`, exponential retry): idempotently deletes `Pod/ws-<id>` and `PVC/ws-<id>` in `sofa-workspaces`.

```mermaid
sequenceDiagram
  participant CLI as sofa CLI
  participant API as sofa-api (:8081/:8082)
  participant PG as Postgres (public + pgboss)
  participant K8S as K8s API (sofa-workspaces)
  participant POD as Pod ws-<id> (sofa-agent)

  CLI->>API: POST /v1/workspaces { project, prompt }
  API->>PG: INSERT Workspace(queued) + WorkspaceBranch; send workspace.schedule
  API-->>CLI: 201 Workspace (state: queued)

  PG->>API: workspace.schedule (DB-only, advisory lock)
  API->>PG: queued -> starting (version+1) + enqueue workspace.start & start-timeout(300s)

  PG->>API: workspace.start (crash-safe K8s I/O)
  API->>PG: Save tokenHash=sha256(tok)
  API->>K8S: Create PVC ws-<id> + Pod ws-<id> (hostUsers: false)
  K8S-->>POD: Schedule on kflix -> init-workspace -> boot.ts + services
  POD->>API: POST :8082/internal/report { ready: true, agentState: "idle" }
  API->>PG: UPDATE starting -> running (WHERE version=expected)
  API-->>POD: 200 { ok: true }

  CLI->>API: DELETE /v1/workspaces/<name>
  API->>PG: UPDATE state=archived, tokenHash=null, version+1
  API->>K8S: Delete Pod + PVC (2s timeout; workspace.cleanup on error)
  API->>PG: send workspace.schedule (wake next queued)
  API-->>CLI: 200 Workspace (state: archived)
```

**Lightweight Kubernetes client (`apps/api/src/k8s.ts`):**
- Narrow `WorkspaceCluster` interface (`createPvc`, `deletePvc`, `createPod`, `deletePod`) implemented over Node 26 `node:https` (~150 lines, zero external K8s SDK deps) with bounded request timeouts (default 10 s, overridable per call e.g. 2 s for inline delete) and IPv6 host bracketing (`[host]` when `KUBERNETES_SERVICE_HOST` contains `:`).
- In-cluster mode reads `/var/run/secrets/kubernetes.io/serviceaccount/ca.crt` once and re-reads `/var/run/secrets/kubernetes.io/serviceaccount/token` per request. Vitest injects an in-memory fake `WorkspaceCluster` directly (no `SOFA_K8S_MODE=fake` test wiring in production config).
- Treats `409 AlreadyExists` on `createPvc` and `404 NotFound` on delete as idempotent success. `createPod` throws `PodAlreadyExistsError` on `409`, as the old pod may still be stopping. Deletes are always graceful, and take the resource's name (`ws-<id>`).

**Workspace PVC & Pod specification (`ws-<id>` in `sofa-workspaces`):**

| Field | Value |
| --- | --- |
| Names & labels | PVC `ws-<id>`, Pod `ws-<id>`; labels `app.kubernetes.io/managed-by: sofa`, `sofa.k-labs.io/workspace-id: <id>`, `sofa.k-labs.io/workspace-name: <name>`, `sofa.k-labs.io/project: <project>`, `sofa.k-labs.io/size: <small\|large>`. |
| PVC | `storageClassName: sofa-workspace`, `accessModes: [ReadWriteOnce]`, `resources.requests.storage`: `5Gi` (`small`, env `SOFA_SMALL_PVC_SIZE`) or `25Gi` (`large`, env `SOFA_LARGE_PVC_SIZE`). |
| Placement & priority | `nodeSelector: { nodepool: kflix }`, `tolerations: [{ key: dedicated, operator: Equal, value: kflix, effect: NoSchedule }]`, `priorityClassName: sofa-workspace`, `restartPolicy: Always`. |
| Pod isolation | `hostUsers: false`, `shareProcessNamespace: false`, `automountServiceAccountToken: false`, `enableServiceLinks: false`, pod `securityContext`: `runAsNonRoot: true`, `runAsUser: 1000`, `runAsGroup: 1000`, `fsGroup: 1000`, `fsGroupChangePolicy: OnRootMismatch`, `seccompProfile: { type: RuntimeDefault }`. Every container sets `allowPrivilegeEscalation: false`, `capabilities: { drop: [ALL] }`. |
| Pod-level resources | Native K8s 1.35 `spec.resources` (no CPU limit): `small` = `requests: { cpu: 100m, memory: 128Mi }`, `limits: { memory: 1Gi }`; `large` = `requests: { cpu: 250m, memory: 256Mi }`, `limits: { memory: 8Gi }`. |
| Volumes | `workspace` (PVC `ws-<id>`), `runtime` (`emptyDir`, `medium: Memory`, `sizeLimit: 64Mi`), `dshm` (`emptyDir`, `medium: Memory`, `sizeLimit: 512Mi`). |
| `init-workspace` | Uses `SOFA_WORKSPACE_IMAGE`; mounts `workspace` at `/workspace` and `runtime` at `/runtime`. Passes directories strictly as positional argv (zero string interpolation): creates `/workspace/home`, `/workspace/repos`, and every persistent `ServiceMount.folder` (`mkdir -p -- "$@"`), and creates every ephemeral `ServiceMount` dir at `/runtime/<service>/<idx>` followed by `chmod 00755 -- "$@"` (clearing `fsGroup`'s `2775` setgid bit for `s6-overlay`). |
| `workspace` container | Uses `SOFA_WORKSPACE_IMAGE`; mounts `workspace` at `/workspace` and `dshm` at `/dev/shm`. Env: `HOME=/workspace/home`, `SOFA_WORKSPACE=1`, `SOFA_WORKSPACE_ID`, `SOFA_WORKSPACE_NAME`, `SOFA_PROJECT_NAME`, `SOFA_API_INTERNAL_URL`, `SOFA_WORKSPACE_TOKEN`, `SOFA_BOOT_CONFIG` (JSON capped `<= 64 KiB`: repos+branches, `setupCommand`, `devCommand`, `instructions`, `prompt`), optional `SOFA_CHEZMOI_REPO`. If `project.secretName` is set: `envFrom: [{ secretRef: { name: project.secretName } }]`. |
| Service containers (`0..N`) | One per `Project.services[]` (`name: service.name`, `image: service.image`). Env: `ServiceVariable`s only (never `SOFA_WORKSPACE_TOKEN` or `project.secretName`). Mounts: `dshm` at `/dev/shm`, plus each `ServiceMount` (`folder != null` -> `workspace` `subPath: <folder>`; `folder == null` -> `runtime` `subPath: <service>/<idx>`). |

**Security boundary honesty:** Because `tini`, `boot.ts`, `sofa-agent`, and `tmux` all run as UID `1000` inside `workspace`, removing `SOFA_WORKSPACE_TOKEN` from child env is accidental-leak hygiene (preventing build logs/crash dumps from printing it), not process isolation from untrusted code in `workspace` (matching `docs/spec.md`: "What an agent can still leak"). Service containers stay isolated via `shareProcessNamespace: false` and never receive `SOFA_WORKSPACE_TOKEN` or `project.secretName`. Hard cluster invariant: **only** workspace-allowed dev Secrets may ever exist in `Namespace/sofa-workspaces` (never `ghcr-pull`, control-plane, or production secrets).

### 4. Pod Runtime & Workspace Image (`packages/pod`, `images/workspace`)

- **`packages/pod`** (TypeScript bundled/executed cleanly by Node 26; `pi-bridge` bundled to standalone JS/TS entrypoint at `/opt/sofa/pi-bridge/index.js` so Pi's `jiti` loader needs no monorepo workspace resolution):
  - **Persistent Unix socket IPC (`/tmp/sofa-agent.sock`, mode `0600`):** Each `pi-bridge` tab holds one persistent connection to `sofa-agent` and writes NDJSON `{ type: "state", state, waitingFor? }`. When a Pi tab exits, crashes, or is `SIGKILL`ed, the kernel closes the socket FD and `sofa-agent` automatically drops that tab's state (zero stale-tab leaks); if `sofa-agent` restarts, `pi-bridge` reconnects with backoff and re-sends its current state.
  - **`pi-bridge`:** Activates only when `ctx.mode === "tui" && !process.env.PI_SESSION_ID` (ignores non-TUI and subagent Pi processes, matching `agent-status.ts`). Maps Pi lifecycle hooks (`pi.on`: `session_start`, `before_agent_start`, `agent_start`, `tool_execution_start`, `message_end`, `ui_prompt_start`, `ui_prompt_end`, `agent_settled`, `session_shutdown`) and subagent channels (`pi.events.on`: `subagents:created|started|resuming|completed|failed|resumed`) to `AgentState`. Clips and sanitizes `waitingFor` (`<= 200` chars, strips `\t`/`\r`/`\n`/control chars). Also injects `/tmp/sofa-instructions.md` (if present) on `before_agent_start` without overwriting `~/.pi/agent/AGENTS.md` or dirtying repo git trees.
  - **`sofa-agent`:** Computes the single most urgent state across connected tabs (`waiting` > `error` > `done` > `working` > `background` > `idle`), debounces bursts (200 ms), and posts `{ ready, agentState, waitingFor, activity }` to `${SOFA_API_INTERNAL_URL}/internal/report` on ready, on state change, and every 60 s as a heartbeat (`activity: true` while `working` or `background`, `false` otherwise).
  - **`boot.ts` (`tini -- node /opt/sofa/boot.js`):**
    1. Spawns `sofa-agent` with `SOFA_WORKSPACE_TOKEN`, waits for `/tmp/sofa-agent.sock`, then removes `SOFA_WORKSPACE_TOKEN` from child env.
    2. Bootstraps each repo in `SOFA_BOOT_CONFIG.repos` at `/workspace/repos/<name>` via `execFileSync('git', ...)` argv arrays (`--` before URLs/branches/paths): if `.git` is absent, runs `git init` + `git remote add origin -- <url>` + `git fetch --depth=1 origin -- <defaultBranch>` + `git checkout -B <branch> FETCH_HEAD` (preserving any pre-created `ServiceMount.folder` subdirectories and their kubelet bind-mount inodes!). If `.git` exists (pod restart), runs `git fetch` without discarding uncommitted changes, and without `--depth`, which would cut the new commits from the workspace's own history.
    3. Applies dotfiles if `SOFA_CHEZMOI_REPO` is set (public repo in INF-57; `chezmoi init --apply --exclude=encrypted,scripts`, best-effort).
    4. Symlinks `~/.pi/agent/extensions/sofa-bridge.js -> /opt/sofa/pi-bridge/index.js` and writes `/tmp/sofa-instructions.md` (read by `pi-bridge`) if `instructions` is set.
    5. Starts tmux session `main` in `/workspace/repos/<repos[0].name>` (or `/workspace/home` for 0-repo projects) using `execFileSync('tmux', ...)` argv arrays: window `pi` runs `pi` (with `remain-on-exit on`, and `-- <prompt>` on the first start, read from `/tmp/sofa-prompt.md` as tmux refuses commands over 16 KB; `pi --continue` otherwise); if `setupCommand` or `devCommand` is set, window `dev` runs them from `/tmp/sofa-setup.sh` and `/tmp/sofa-dev.sh` (also for tmux's limit) while services come up in parallel.
    6. Signals `sofa-agent` to report `{ ready: true, agentState: "idle" }`, then monitors `sofa-agent` (exiting non-zero if it dies unexpectedly).
- **`images/workspace/Dockerfile`:**
  - `debian:trixie-slim`, non-root user `sofa` (`1000:1000`), system packages (`tini`, `tmux`, `git`, `curl`, `ca-certificates`, `openssh-client`, `python3`, `postgresql-client`, `ripgrep`, `fd-find`, `procps`, `build-essential`, `pkg-config`, `libssl-dev`, plus Chromium Linux shared runtime libs needed by headless Chrome / Watch Club E2E: `libnss3`, `libnspr4`, `libatk1.0-0`, `libatk-bridge2.0-0`, `libcups2`, `libdrm2`, `libxkbcommon0`, `libxcomposite1`, `libxdamage1`, `libxfixes3`, `libxrandr2`, `libgbm1`, `libasound2t64`, `libpango-1.0-0`, `libcairo2`), Node 26, `gh`, `mise`, `chezmoi`, and `/opt/sofa/{boot.js,sofa-agent.js,pi-bridge/index.js}`.
  - Last layer: `@earendil-works/pi-coding-agent` (per parent spec, so Pi updates rebuild only the final layer).
  - Published by `.github/workflows/ci.yml` on `main` to `ghcr.io/nat-e/sofa-workspace:sha-<short>` and `:main` (marked **public** once on GitHub after first push, matching parent spec).

### 5. CLI (`apps/cli`)

| Command | Behavior |
| --- | --- |
| `sofa new <project> [brief...] [--name <name>] [--json]` | Calls `POST /v1/workspaces` (joining trailing `[brief...]` words as `prompt`). Prints name, state, project, and branches (or JSON). |
| `sofa ls [--all] [--tsv] [--json]` | Calls `GET /v1/workspaces` (`?includeArchived=true` with `--all`). Default prints aligned table (`NAME`, `PROJECT`, `KIND`, `STATE`, `AGENT`, `BRANCH`; `"-"` for 0-repo projects) or `"No workspaces."`. `--tsv` emits 0 lines when empty, otherwise urgency-sorted tab-separated columns (`name\tproject\tkind\tstate\tagentState\twaitingFor\tbranch`; `""` for missing `waitingFor`/branch, with runs of control characters replaced by a space). |
| `sofa rm <workspace> [--json]` | Calls `DELETE /v1/workspaces/<encodeURIComponent(workspace)>`. Prints `"Removed workspace <name>"` or JSON. |

### 6. `klabs` Infrastructure (`nat-e/klabs`)

| Path / Resource | Specification |
| --- | --- |
| `terraform/catalog/modules/cluster/kflix_server.tf` | Add `"user.max_user_namespaces" = "1024"` to the existing `SysctlConfig.params` block (applies live to `klabs-kflix-2770800` with zero reboot; `RuntimeDefault` seccomp still blocks `unshare`/`clone(CLONE_NEWUSER)` inside pods; CX33 stays `0`). |
| `k8s/apps/sofa-workspaces.yaml` + `k8s/components/sofa-workspaces/` | Argo CD app + Kustomization (`namespace: sofa-workspaces`): `Namespace/sofa-workspaces` (`sync-wave: "-2"`, `Prune=false,Delete=false`, `pod-security.kubernetes.io/enforce: restricted`), `Role/sofa-api-workspaces` + `RoleBinding/sofa-api-workspaces` (verified via `kustomize build` that `subjects[0].namespace: sofa` is preserved!) granting `ServiceAccount/sofa-api` `get, list, watch, create, delete` on `pods` and `persistentvolumeclaims` **only**, and `CiliumNetworkPolicy/sofa-workspaces`. |
| `CiliumNetworkPolicy/sofa-workspaces` | `endpointSelector: {}`. **Ingress:** `[{}]` (default-deny all ingress). **EgressDeny:** `toEntities: [host, remote-node, kube-apiserver]` (note Cilium evaluates `kube-apiserver` post-DNAT on port `6443`). **Egress:** (1) `kube-system`/`kube-dns` UDP+TCP `53`; (2) `sofa`/`sofa-api` TCP `8082`; (3) public internet via `toCIDRSet` — `0.0.0.0/0` except `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `224.0.0.0/4`, `240.0.0.0/4`, `2.29.145.61/32` (CX33 public IPv4), `135.181.218.151/32` (kflix public IPv4); `::/0` except `::/128`, `::1/128`, `::ffff:0:0/96`, `64:ff9b::/96`, `fc00::/7`, `fe80::/10`, `ff00::/8`, plus the live-verified IPv6 `/64` prefixes of CX33 and `kflix` (verified via `talosctl` before applying). |
| `k8s/components/sofa/` updates | Add `ServiceAccount/sofa-api`; set `serviceAccountName: sofa-api` and `automountServiceAccountToken: true` on `Deployment/sofa-api` plus env vars (`SOFA_WORKSPACES_NAMESPACE=sofa-workspaces`, `SOFA_WORKSPACE_IMAGE`, `SOFA_STORAGE_CLASS=sofa-workspace`, `SOFA_PRIORITY_CLASS=sofa-workspace`, `SOFA_API_INTERNAL_URL=http://sofa-api-internal.sofa.svc.cluster.local:8082`). Update `CiliumNetworkPolicy/sofa-api`: add ingress from `sofa-workspaces` -> TCP `8082` and egress `toEntities: [kube-apiserver]`. |

## Key Decisions & Assumed Defaults

**Decisions:**
- **`hostUsers: false` on workspace pods + `user.max_user_namespaces = "1024"` on `kflix` only:** Closes the XFS `chproj 0` quota escape verified in INF-55 while preserving XFS quotas and reflinks via idmapped mounts on Linux `6.18.58` / containerd v2 / K8s `1.35.10`.
- **Nullable `ServiceMount.folder` for ephemeral runtime dirs:** Supports Postgres `/var/run/postgresql`, `s6-overlay` `/run`, and any future service with zero service-specific code in Sofa.
- **Node 26 `boot.ts` over bash + `jq`:** Eliminates shell/flag injection from prompts, commands, and mount paths via `execFileSync` argv arrays and `git init/fetch/checkout` preserving bind-mounted subdirs.
- **Persistent Unix socket IPC (`pi-bridge` -> `sofa-agent`):** Kernel FD close automatically drops crashed/killed tabs with zero stale-state leaks.
- **Split `workspace.schedule` (DB-only, `policy: 'stately'`) from `workspace.start` (crash-safe K8s I/O, `policy: 'exclusive'`) + 300s `workspace.start-timeout`:** Prevents dropped ticks, stranded slots, duplicate-token pods, and archived-workspace resurrection.
- **Lightweight typed K8s client (`apps/api/src/k8s.ts`) over `@kubernetes/client-node`:** Minimal surface (4 REST endpoints), projected SA token rotation, direct Vitest injection without prod test flags.
- **Separate `k8s/components/sofa-workspaces/` Argo CD app:** Keeps `k8s/components/sofa/kustomization.yaml`'s `namespace: sofa` intact while cleanly isolating workspace namespace, RBAC, and Cilium policy.

**Assumed defaults:**
- **PVC sizes:** `5Gi` (`small`) and `25Gi` (`large`; 4 large = 100 GiB within `/var`'s 200 GiB `EPHEMERAL`).
- **Branch prefix:** `sofa/<workspace.name>` for writable repos; `defaultBranch` for `read` repos.
- **Shared memory:** pod-scoped `emptyDir` (`medium: Memory`, `sizeLimit: 512Mi`) mounted at `/dev/shm`.
- **`ghcr.io/nat-e/sofa-workspace`:** public package (matching `docs/spec.md`), pinned in `klabs` as `sha-<short>@sha256:<digest>`.

## Acceptance Criteria (Test Gate)

**`nat-e/sofa` automated checks & tests:**
- [ ] `pnpm check` (`tsc`, Biome, `prisma migration check`) and `pnpm test` pass cleanly.
- [ ] **Migration & schema:** `prisma db migrate --no-advance-ref` and `prisma db verify` succeed against Postgres 18 alongside `pg-boss` on the `pgboss` schema; `DELETE /v1/projects/:name` returns `204` when empty and `409 PROJECT_HAS_WORKSPACES` when workspaces exist; `ServiceMount.folder` accepts both a relative path and `null`.
- [ ] **API & queue integration (Postgres 18 + injected fake `WorkspaceCluster`):**
  - `POST /v1/workspaces` queues a workspace with assigned `WorkspaceBranch` rows; `workspace.schedule` -> `workspace.start` allocates a slot, transitions `queued -> starting`, creates PVC + Pod with `hostUsers: false`, `shareProcessNamespace: false`, `priorityClassName: sofa-workspace`, pod-level `spec.resources`, and service containers/mounts.
  - A 5th `large` workspace stays `queued` while a `small` workspace still starts (no head-of-line blocking); removing an active `large` workspace starts the queued 5th automatically. `project.maxWorkspaces` is enforced similarly.
  - `Settings.paused` or `Project.paused` rejects `POST /v1/workspaces` with `409`.
  - Crash retry of `workspace.start` rotates `tokenHash`, stops any stale pod gracefully, and only creates the new one once the old one is gone; 300 s start timeout transitions stuck `starting` workspaces to `failed` and frees the slot; `DELETE` racing mid-start cleans up and cannot be resurrected to `failed`.
  - `POST /internal/report` authenticates by `tokenHash`, allowlists `starting | running | sleeping`, transitions `starting -> running`, clears `waitingFor` when leaving `waiting`, and returns `401` after `DELETE`.
- [ ] **`packages/pod` & CLI:** unit tests cover `boot.ts` (pre-existing mount dir preserved across `git init/fetch/checkout`, argv safety with shell metacharacters in prompts/commands), `pi-bridge` (TUI-only guard, `pi.on` + `pi.events.on` mapping, `waitingFor` clipping/sanitizing, instructions injection), `sofa-agent` (multi-tab urgency precedence + FD-close tab removal), and CLI `sofa new`, `sofa ls` (table, empty `--tsv` = 0 lines, 0-repo `""`/`"-"`, sanitized TSV), and `sofa rm`.
- [ ] **CI:** builds and publishes `ghcr.io/nat-e/sofa-workspace` on `main` (bootstrap step: mark package public on GitHub once) and compiles the `sofa` CLI binary.

**`nat-e/klabs` & live end-to-end verification on `klabs-kflix-2770800`:**
- [ ] `klabs` `checks.yml` (verifying `kustomize build` preserves `RoleBinding.subjects[0].namespace: sofa`) and OpenTofu `plan.yml` pass (in-place `kflix` sysctl update only, zero replace/destroy); `user.max_user_namespaces` reads `1024` on `kflix` without reboot and stays `0` on CX33.
- [ ] **Multi-service & life project E2E:** `sofa new watch_club "smoke test"` starts a `large` pod on `kflix` with `hostUsers: false`, `PriorityClass: sofa-workspace`, XFS-quota PVC, all 5 services reachable on `localhost`, repo checked out on `sofa/<name>` preserving `/media` mount inode, tmux `main` running (`remain-on-exit`), and `sofa ls` showing `state: running`. `sofa new life` (0 repos, 0 services) also reaches `state: running`.
- [ ] **Isolation & quota-escape checks (inside a running workspace pod):**
  - Clearing the XFS project ID (`FS_IOC_FSSETXATTR` via `python3` `fcntl.ioctl` / `chproj 0`) fails with `EINVAL`; filling `/workspace` hits `ENOSPC` without affecting sibling pods or `postgres-1`.
  - Connections fail/timeout to: Kubernetes API (`10.48.96.1:443`, `2.29.145.61:6443`, CX33 IPv6 `:6443`), Talos API (`10.48.88.2:50000`, `135.181.218.151:50000`, `2.29.145.61:50000`), production Postgres (`postgres-rw.kflix:5432`), `sofa-api-private.sofa:8081`, Tailscale `100.64.0.0/10`, `169.254.169.254`, and a sibling workspace pod's IP.
  - `/var/run/secrets/kubernetes.io` is absent; outbound HTTPS to public internet and `POST http://sofa-api-internal.sofa.svc.cluster.local:8082/internal/report` succeed.
- [ ] **Clean removal:** `sofa rm <workspace>` deletes Pod `ws-<id>`, PVC `ws-<id>`, PV, `/var/mnt/sofa-workspaces/pvc-*`, and XFS quota (`bhard=0`), and the workspace's old bearer token receives `401` from `:8082/internal/report`.

**High-risk areas (human diff check required):** `CiliumNetworkPolicy/sofa-workspaces` (IPv4/IPv6 exclusions & `egressDeny`), `sofa-api` RBAC (`k8s/components/sofa-workspaces/rbac.yaml`), `kflix_server.tf` sysctl (`user.max_user_namespaces`), workspace token hashing/auth/revocation, and `DELETE` vs `workspace.schedule`/`workspace.start` concurrency.
