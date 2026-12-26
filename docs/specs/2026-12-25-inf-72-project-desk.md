# Give each project a desk that can start and follow work

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-72](https://linear.app/kotor/issue/INF-72/give-each-project-a-desk-that-can-start-and-follow-work)

## Goal & Outcome

Give every project one long-lived **desk** workspace (`kind: 'desk'`) on its default branch for questions, planning, and life projects—opened, created, or woken in a single command (`sofa desk <project>`). From a desk, Pi can list and inspect workspaces in its own project (including their latest assistant reply and message history), start new task workspaces on their own branches, wake sleeping tasks, and send follow-up messages even while a target workspace is asleep—without ever holding a pod token in Pi's environment, touching another project, deleting workspaces, or editing project settings.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Prisma 8 schema & migration (`apps/api/src/prisma/contract.prisma`):**
    - Add a partial unique index on `Workspace(projectId)` where `kind = 'desk' AND state <> 'archived'` (using Prisma 8 wire naming `name: "Workspace_one_open_desk_per_project"`) enforcing at most one open desk per project.
    - Add nullable `Workspace.lastOutput` (`String?`) so interactive workspaces report their latest settled assistant reply excerpt (<= `4_000` chars) for desks to inspect even after a task falls asleep.
  - **Shared contract (`packages/contract`):**
    - Add `MAX_LAST_OUTPUT_LENGTH = 4_000` to `limits.ts` (keeping `pi-bridge`, `desk-tools.ts`, and `agent-connection.ts` Zod-free).
    - Add optional `lastOutput` (`TextSchema.trim().min(1).max(MAX_LAST_OUTPUT_LENGTH).optional()`, non-nullable) to `WorkspaceReportSchema` (`workspace.ts`).
    - Add `desk.ts` (`DeskStartWorkspaceRequestSchema`, `DeskWorkspaceListResponseSchema`, `DeskWorkspaceDetailSchema`, `DeskSendMessageResponseSchema`) re-exported from `index.ts`. `MIN_CLI_VERSION` stays `'0.2.0'`.
  - **Control plane (`apps/api`):**
    - Private `:8081` endpoint `POST /v1/projects/:name/desk` (no request body, matching `/wake` and `/sleep`; atomic get-or-create-or-wake for the project's single open desk, with `branch: repo.defaultBranch` on every repo and `<project>-desk` naming with collision fallback).
    - Desk resource sizing & isolation in `workspace-store.ts` and `workspace-manifests.ts`: `desk` always runs as `small` (`1Gi` RAM, `5Gi` PVC, zero `large` slot consumption, exempt from `project.maxWorkspaces`), skips `preparedRunId`, omits service containers, `devCommand`, and preview URLs (enforced centrally in `selectPreviews()` for both `/urls` and `public-server.ts`), strips `setupCommand` on `large` projects while keeping `setupCommand` on `small` projects, exposes `SOFA_WORKSPACE_KIND` on all workspace pods, and labels pods/PVCs with `sofa.k-labs.io/kind`.
    - Internal `:8082` desk routes (`apps/api/src/desk-routes.ts`, mounted at `/internal/desk/*`): audit-logging middleware wrapping strict `requireDesk` (`workspace.kind === 'desk'`, rejecting `task`/`job`/`triage` with `403 FORBIDDEN`), strict SQL-level `projectId` scoping on every read/write, desk spawn safety cap (`10` open tasks per project, `409 DESK_TASK_LIMIT_REACHED`), bounded list pagination (`?limit=`, default `50`, max `100`, with `total`), and five endpoints (`GET /workspaces`, `GET /workspaces/:idOrName`, `POST /workspaces`, `POST /workspaces/:idOrName/messages`, `POST /workspaces/:idOrName/wake`) plus phased wiring for `INF-73`'s `projectId`-scoped `ScheduleManager` endpoints (`/internal/desk/schedules*`).
    - Update `recordReport()` to persist `lastOutput` only when supplied on a report (never overwriting on heartbeats where it is omitted).
  - **Pod runtime & Pi desk tools (`packages/pod`):**
    - Extend `sofa-agent` (`/tmp/sofa-agent.sock`) with one-shot `output` reports and one-shot `desk-*` NDJSON RPCs (tracked separately from Pi `tabs`, validating payloads/refs with Zod before calling `:8082/internal/desk/*` with `SOFA_WORKSPACE_TOKEN`, never exposing the token to Pi).
    - Capture the final assistant reply excerpt on non-aborted `agent_settled` in `pi-bridge.ts` and send a dedicated one-shot `{ type: 'output', text, primary? }` message through `sofa-agent` -> `POST /internal/report`.
    - Add `packages/pod/src/desk-tools.ts`, registered from `pi-bridge.ts` strictly when `ctx.mode === 'tui' && !env.PI_SESSION_ID && env.SOFA_WORKSPACE === '1' && env.SOFA_WORKSPACE_KIND === 'desk'`, providing 5 native Pi tools with `promptSnippet` (`sofa_list_workspaces`, `sofa_get_workspace`, `sofa_start_workspace`, `sofa_send_message`, `sofa_wake_workspace`), bounded formatted text outputs, and a brief desk system-prompt section on `before_agent_start` gated on the exact same desk-TUI flag.
    - Pin `typebox` (`1.3.27`, matching Pi `1.11.0`) in `packages/pod/package.json` `devDependencies`, and split `pi-bridge/index` into its own `build()` call in `packages/pod/build.ts` with Pi's host-provided modules externalized.
  - **CLI (`apps/cli`):**
    - Add `sofa desk <project> [--ssh] [--no-attach] [--json]` (opens/creates/wakes the project's desk, rejects `--ssh` with `--no-attach` or `--json`, updates `workspacesCache`, prints neutral summary on `--no-attach`, and attaches via `attachWorkspace` otherwise).
- **Out of scope:**
  - `nat-e/klabs` manifests, RBAC, or Cilium policy changes (workspace pods already reach `:8082`, gateway already forwards `/v1/*`, and `pods/log` RBAC is not needed).
  - `nat-e/pi-extensions` changes (desk tools belong in `nat-e/sofa`'s `packages/pod` so they stay version-locked with `@sofa/contract` and `sofa-agent` and never install on Nathan's Mac).
  - `chezmoi` / `agent-tmux` changes (`sofa ls --tsv` already emits `kind` and `<project>-desk` names, so desks automatically appear in `Alt+s` with attach on `Enter` and sleep on `Ctrl+d`).
  - Metorial Cloud Outpost / external SaaS MCP tools (`INF-70`) and Metorial skills (`INF-71`).
  - Triage `workspace_propose` (`INF-76`) and read-only `workspace_list`/`workspace_read` inside `task` workspaces (deferred until needed; INF-72 keeps `/internal/desk/*` strictly `desk`-only).
  - Giving desks destructive or admin actions (`rm`, `sleep`, project edits, global settings, pause/resume).

## Architecture & Boundaries

```mermaid
flowchart LR
  CLI["sofa CLI\nsofa desk &lt;project&gt;"] -->|"Tailscale HTTPS"| PRIV["apps/api (:8081)\nPOST /v1/projects/:name/desk"]

  subgraph cp ["apps/api (Node 26, ns: sofa)"]
    PRIV --> WMGR["WorkspaceManager\nopenDesk · create · wake · sendMessage"]
    INT["internal-app.ts (:8082)\nauthenticateWorkspace -> audit -> requireDesk\n/internal/desk/*"]
    INT --> WMGR
    INT --> WSTORE["workspace-store.ts\nprojectId-scoped queries + row locks"]
    SMGR["ScheduleManager (INF-73, phased)\nprojectId-scoped schedules"] -.-> INT
    WMGR --> WSTORE
  end

  PG[("Postgres 18\nWorkspace (partial unique desk)\nWorkspaceBranch · Message")]
  K8S["K8s API\nns: sofa-workspaces"]

  subgraph desk_pod ["Desk Pod ws-&lt;id&gt; (kind: desk, small 1Gi, 0 services, default branch)"]
    PI["Pi TUI\npi-bridge + desk-tools\n(SOFA_WORKSPACE_KIND=desk,\nNO SOFA_WORKSPACE_TOKEN)"]
    AGENT["sofa-agent\n(/tmp/sofa-agent.sock 0600,\nholds SOFA_WORKSPACE_TOKEN)"]
    PI <-->|"NDJSON RPCs (per-call UDS)\n+ persistent tab state"| AGENT
  end

  subgraph task_pod ["Task Pod ws-&lt;other&gt; (same project)"]
    TPI["Pi TUI (pi-bridge)\nno desk tools"] <--> TAGENT["sofa-agent\nreports state + one-shot output,\npolls /internal/messages"]
  end

  WSTORE --> PG
  WMGR --> K8S
  K8S -.-> desk_pod
  K8S -.-> task_pod
  AGENT -->|"Bearer desk token\n/internal/desk/*"| INT
  TAGENT -->|"Bearer task token\n/internal/report · /messages"| INT
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `packages/contract` (`desk.ts`, `workspace.ts`, `limits.ts`) | Desk request/response schemas (`DeskStartWorkspaceRequestSchema`, `DeskWorkspaceListResponseSchema`, `DeskWorkspaceDetailSchema`, `DeskSendMessageResponseSchema`), `MAX_LAST_OUTPUT_LENGTH`, optional non-nullable `lastOutput` on `WorkspaceReportSchema` | Accept a `project` or `kind` field on `DeskStartWorkspaceRequestSchema`; import Node/HTTP/Prisma; break `MIN_CLI_VERSION` |
| `apps/api/src/workspace-store.ts` & `workspace-manager.ts` | Atomic `openDesk()` (`Project FOR NO KEY UPDATE` + open desk `FOR UPDATE` + partial unique index), `effectiveSize()`, `selectPreviews()` zero-preview rule for desks, `findProjectWorkspaceDetail()`, `changeWorkspace()` with SQL `projectId` filter before `FOR UPDATE`, desk open-task cap (`10`), `lastOutput` persistence in `recordReport()` | Expose cross-project rows, `tokenHash`, or `previewToken`; lock cross-project rows; let a desk consume a `large` slot or `project.maxWorkspaces` |
| `apps/api/src/desk-routes.ts` & `internal-app.ts` | Audit-logging middleware wrapping `requireDesk` (`kind === 'desk'`), `/internal/desk/*` routes on `:8082`, identical `404` on missing vs cross-project targets, bounded `?limit=` pagination | Mount desk routes on `:8080`/`:8081`; log prompts, message text, `lastOutput`, or tokens; expose `DELETE`, project edits, or settings/pause routes |
| `apps/api/src/workspace-manifests.ts` | Setting `SOFA_WORKSPACE_KIND` & `sofa.k-labs.io/kind`, enforcing `effectiveSize()` and `preparedRunId = null` in `buildPvc()`/`buildPod()`, building `desk` pods as `small` with 0 services, no `devCommand`, no preview URLs, and keeping `setupCommand` only for `small` projects | Clone prepared copies into a `5Gi` desk PVC, start project services on a desk, or run `setupCommand` on a `large` project desk |
| `packages/pod` (`protocol.ts`, `agent.ts`, `agent-connection.ts`, `pi-bridge.ts`, `desk-tools.ts`, `build.ts`, `package.json`) | One-shot `output` messages and per-call `desk-*` UDS RPCs in `sofa-agent`, `lastOutput` capture on non-aborted `agent_settled`, TUI-only `SOFA_WORKSPACE_KIND=desk` tool registration with `promptSnippet` and bounded formatting, split `pi-bridge/index` esbuild target with externalized `typebox` | Expose `SOFA_WORKSPACE_TOKEN` or `:8082` URL to Pi; bundle Zod into `pi-bridge`/`desk-tools`/`agent-connection`; register desk tools or desk prompt in `task`/`job`/`triage`, subagents, or non-Sofa sessions; mutate `this.tabs` on desk RPC sockets |
| `apps/cli` (`cli.ts`, `api.ts`, `workspaces.ts`) | `sofa desk <project> [--ssh] [--no-attach] [--json]`, flag validation, cache upsert, neutral `--no-attach` output, handoff to `attachWorkspace()` | Talk to Kubernetes directly or auto-retry a failed desk silently |

**Dependency direction:** `apps/api`, `apps/cli`, and `packages/pod` depend only on `packages/contract`. Inside the desk pod, `desk-tools.ts` talks only to `sofa-agent` over `/tmp/sofa-agent.sock`, and only `sofa-agent` talks to `sofa-api-internal:8082`.

**Security boundary honesty:** Inside the `workspace` container, `boot.ts`, `sofa-agent`, `tmux`, and `pi` all run as UID `1000`. Stripping `SOFA_WORKSPACE_TOKEN` from Pi's environment and routing desk tool calls through `/tmp/sofa-agent.sock` prevents accidental leaks into terminal output, crash dumps, or LLM context and keeps Pi decoupled from HTTP auth. The **authoritative enforcement boundary** is `sofa-api`'s `:8082` internal listener (`authenticateWorkspace` + audit middleware + `requireDesk` + SQL `projectId` scoping + route allowlist + desk open-task cap) combined with `CiliumNetworkPolicy/sofa-workspaces` (which blocks `:8081`, other pods, and cluster APIs). Even if code running inside a desk pod bypassed `sofa-agent` and called `:8082` directly, it could never cross projects, delete a workspace, spawn more than `10` open tasks, or change project/global settings.

## Data Model & Interfaces

### 1. Prisma 8 Schema & Desk Lifecycle (`apps/api/src/prisma/contract.prisma`)

```mermaid
erDiagram
  Project ||--o{ Workspace : "has (at most 1 open desk)"
  Workspace ||--o{ WorkspaceBranch : "works on (defaultBranch for desk)"
  Workspace ||--o{ Message : receives

  Workspace {
    uuid id PK
    uuid projectId FK "partial UK where kind='desk' AND state<>'archived'"
    string name UK
    WorkspaceKind kind "task | desk | triage | job"
    WorkspaceState state
    AgentState agentState
    string lastOutput "new, nullable, <= 4000 chars"
    datetime lastActiveAt
  }
```

```mermaid
stateDiagram-v2
  [*] --> queued: POST /v1/projects/:name/desk\n(no open desk, !paused)
  queued --> starting: slot free\n(small 1Gi, 0 services, no prepared copy)
  starting --> running: ready=true (Pi TUI + sofa_* desk tools)
  running --> sleeping: 30m idle or sofa sleep
  sleeping --> asleep: pod gone (PVC kept)
  sleeping --> queued: sofa desk / wake / message while sleeping
  asleep --> queued: sofa desk / wake / message (!paused)
  starting --> failed: pod crash / start failure
  running --> failed: pod crash / OOM
  failed --> queued: sofa retry (keeps PVC)
  running --> archived: sofa rm (deletes PVC, frees unique desk slot)
  asleep --> archived: sofa rm (frees unique desk slot)
  failed --> archived: sofa rm (frees unique desk slot)
  archived --> [*]
```

Migration `add_project_desks` makes two additive changes to `model Workspace` (using verified Prisma 8.0.1 wire-named partial unique index syntax so `prisma db verify` passes without triggering `PN_EXACT_NAME_BODY_COMPARISON`):

```prisma
// Added to model Workspace:
/// The latest settled assistant reply excerpt reported by Pi, for a project's desk to inspect.
lastOutput       String?

// Added index on model Workspace:
@@index([projectId], unique: true, where: sql`kind = 'desk' AND state <> 'archived'`, name: "Workspace_one_open_desk_per_project")
```

- Removing a desk (`sofa rm <desk>`) sets `state = 'archived'`, freeing the partial unique index so `sofa desk <project>` can later create a new desk cleanly.
- Because `Workspace.name` stays globally unique across archived workspaces, recreating a desk after archiving derives `<slug>-desk` first and falls back to `<slug>-desk-<4hex>` on `Workspace_name_key` `23505`.
- Prisma 8 appends a body hash suffix to wire-named indexes (`Workspace_one_open_desk_per_project_<hash>`), so `openDesk()` matches unique violations on this index with `error.constraint?.startsWith('Workspace_one_open_desk_per_project_')`.

### 2. Shared Contract (`packages/contract`)

Strictly additive (`MIN_CLI_VERSION` remains `'0.2.0'`):

- **`packages/contract/src/limits.ts`:** export `MAX_LAST_OUTPUT_LENGTH = 4_000`.
- **`packages/contract/src/workspace.ts`:** add `lastOutput: TextSchema.trim().min(1).max(MAX_LAST_OUTPUT_LENGTH).optional()` to `WorkspaceReportSchema` (non-nullable: omitting `lastOutput` on heartbeats preserves the stored value, and blank/NUL values are rejected). (`WorkspaceSchema` and `GET /v1/workspaces` stay unchanged so `sofa ls` and the CLI offline cache stay compact.)
- **`packages/contract/src/desk.ts`** (re-exported from `index.ts`):

```ts
import {z} from 'zod';
import {TextSchema} from './project.ts';
import {
  WorkspaceMessageSchema,
  WorkspaceNameSchema,
  WorkspaceSchema,
  WorkspaceStateSchema,
} from './workspace.ts';

/** The body of `POST /internal/desk/workspaces`. Project and kind (`task`) are fixed server-side. */
export const DeskStartWorkspaceRequestSchema = z.strictObject({
  name: WorkspaceNameSchema.optional(),
  prompt: TextSchema.trim().min(1).max(32_768),
});
export type DeskStartWorkspaceRequest = z.infer<typeof DeskStartWorkspaceRequestSchema>;

/** The body of `GET /internal/desk/workspaces`. */
export const DeskWorkspaceListResponseSchema = z.object({
  workspaces: z.array(WorkspaceSchema),
  /** Total matching workspaces in this project before applying `limit`. */
  total: z.number().int().nonnegative(),
});
export type DeskWorkspaceListResponse = z.infer<typeof DeskWorkspaceListResponseSchema>;

/** The body of `GET /internal/desk/workspaces/:idOrName`. */
export const DeskWorkspaceDetailSchema = z.object({
  workspace: WorkspaceSchema,
  /** The latest settled assistant reply excerpt reported by Pi, or null if none yet. */
  lastOutput: z.string().nullable(),
  /** The most recent messages sent to this workspace (up to 20), oldest first. */
  messages: z.array(WorkspaceMessageSchema),
  /** Total number of stored messages for this workspace. */
  totalMessages: z.number().int().nonnegative(),
});
export type DeskWorkspaceDetail = z.infer<typeof DeskWorkspaceDetailSchema>;

/** The body of `POST /internal/desk/workspaces/:idOrName/messages`. */
export const DeskSendMessageResponseSchema = z.object({
  message: WorkspaceMessageSchema,
  workspaceState: WorkspaceStateSchema,
});
export type DeskSendMessageResponse = z.infer<typeof DeskSendMessageResponseSchema>;
```

### 3. Control Plane Private API, Sizing & Manifests (`apps/api`)

**Private listener (`:8081`, in `project-routes.ts` behind `requireSupportedCli`; `404` on `:8080` and `:8082`):**

| Method & Path | Request | Success | Error codes |
| --- | --- | --- | --- |
| `POST /v1/projects/:name/desk` | No request body (matches `/wake` and `/sleep`) | `201` `Workspace` + `Location` (created), or `200` `Workspace` (existing/woken) | `404 NOT_FOUND`, `409 SOFA_PAUSED \| PROJECT_PAUSED` |

**Atomic `openDesk(database, projectName)` (`workspace-store.ts` & `workspace-manager.ts`):**
1. Validate `projectName` (`ProjectNameSchema`, invalid -> `null` -> `404`).
2. Retry loop (up to `MAX_NAME_ATTEMPTS = 10` on `error.constraint === 'Workspace_name_key' || error.constraint?.startsWith('Workspace_one_open_desk_per_project_')` with `UNIQUE_VIOLATION` `23505`, matching `createWorkspace()`):
   - Start a transaction locking the `Project` row with `.forNoKeyUpdate()` (`null` -> return `null`), serializing concurrent desk creation for this project without blocking unrelated foreign-key checks.
   - Query and lock the existing open desk in one step: `WHERE projectId = project.id AND kind = 'desk' AND state <> 'archived'` with `.forUpdate()`.
   - **If found** (explicit handling of every non-`archived` `WorkspaceState`):
     - `running | starting | queued | failed | proposed`: return `{ workspace, created: false }` unchanged (a `running` desk still opens when paused; a `failed` desk is returned with its `failureReason` so the CLI tells Nathan to run `sofa retry` or `sofa rm` instead of silently hiding crash reasons).
     - `asleep | sleeping`: run `wakeLocked(tx, locked)` on the already-locked desk row (enforcing `Settings.paused` / `Project.paused` -> `409`), returning `{ workspace, created: false }`.
   - **If not found:**
     - Enforce `findPause(settings, project)` (`409 SOFA_PAUSED | PROJECT_PAUSED`).
     - Derive desk name: `deriveDeskName(project.name, attempt)` — base `<slug(project.name, max 25)>-desk` on attempt 1 (e.g., `watch-club-desk`, `life-desk`), or `<slug(project.name, max 20)>-desk-<4hex>` on subsequent attempts (always valid `WorkspaceNameSchema`, `<= 30` chars).
     - Insert `Workspace` (`kind: 'desk'`, `state: 'queued'`, `prompt: null`, `previewToken: randomBytes(16).toString('hex')`, `lastActiveAt: now()`).
     - Insert `WorkspaceBranch` rows for every `project.repos[]` with **`branch: repo.defaultBranch`** (preserving `direct` commit workflow for life projects and `branches` `pre-push` guardrail for code projects).
     - Return `{ workspace, created: true }`.
3. Post-commit in `WorkspaceManager.openDesk()`: call `continueWaking(workspace.state)` (triggers `requestSchedule()` when `queued` or `onSleepActivity()` when `sleeping`).

**Scoped workspace mutations & open-task cap (`workspace-store.ts`):**
- Thread optional `{ projectId?: string }` into `changeWorkspace()` (filtering `projectId` in the SQL `WHERE` clause *before* `.forUpdate()`, so cross-project targets are never locked and immediately return `null` -> `404`).
- Thread optional `{ projectId?: string; senderWorkspaceId?: string }` into `createMessage()` and `{ projectId?: string }` into `wakeWorkspace()`:
  - In `createMessage()`: reject `locked.id === senderWorkspaceId` with `409 CANNOT_MESSAGE_SELF`, and reject `locked.kind === 'job' || locked.kind === 'triage'` or `!canRun(locked.state)` with `409 WORKSPACE_NOT_MESSAGEABLE` **before** checking `Settings.paused` / `Project.paused`.
  - In `wakeWorkspace()`: reject `locked.kind === 'job' || locked.kind === 'triage'` or `!canRun(locked.state)` with `409 WORKSPACE_NOT_WAKEABLE` **before** checking pauses.
- In `createWorkspace()`: accept optional `{ maxOpenTasks?: number }`. When set (by `POST /internal/desk/workspaces` with `MAX_DESK_OPEN_TASKS = 10`), lock the `Project` row with `.forNoKeyUpdate()` inside the insert transaction and count `WHERE projectId = project.id AND kind = 'task' AND state <> 'archived'`; if `>= maxOpenTasks`, throw `WorkspaceRefusalError('DESK_TASK_LIMIT_REACHED', ...)` (`409`).

**Desk sizing, slots, previews & pod manifests (`workspace-store.ts`, `workspace-manifests.ts`):**
- Pure helper `effectiveSize(kind: WorkspaceKind, projectSize: Project['size']): Project['size']` returns `'small'` when `kind === 'desk'`, else `projectSize`.
  - Used in `toWorkspace()`, `fillSlots()`, and enforced defensively inside both `buildPvc()` (`5Gi`) and `buildPod()` (`1Gi` memory limit, `100m` CPU / `128Mi` memory request).
  - In `fillSlots()`: `kind === 'desk'` neither consumes a `large` slot nor counts against `project.maxWorkspaces` (both when tallying active pods and when checking slots for queued workspaces—at most 1 open desk per project exists, and a project with `maxWorkspaces: 1` must still be able to run a task alongside its running desk). `Settings.paused` and `Project.paused` still gate desk scheduling identically to all other workspaces.
- In `selectPreviews()` (`workspace-store.ts`): select `kind` alongside `id`, `name`, `state`, `version`, `previewToken`, and return `previews: row.kind === 'desk' ? [] : (project?.previews ?? [])` in both `findWorkspacePreviews()` and `findWorkspaceByPreviewToken()` so BOTH `GET /v1/workspaces/:idOrName/urls` and `public-server.ts` enforce zero desk previews from a single place.
- In `findStartingWorkspace()` **and** defensively inside `buildPod()`: desks always use `effectivePreparedRunId = null` (never clones a multi-GB prepared copy into a `5Gi` desk PVC).
- In `buildPod()`:
  - Add `SOFA_WORKSPACE_KIND: workspace.kind` to `workspace` container env (for all workspace kinds) and `'sofa.k-labs.io/kind': workspace.kind` to pod/PVC metadata labels.
  - When `workspace.kind === 'desk'`:
    - Always enforce `effectiveSize(workspace.kind, workspace.size)` (`'small'`) and `effectivePreparedRunId = null`.
    - Pass empty `services` to `buildInitContainer` (creates only `/workspace/home` and `/workspace/repos`) and `buildServiceContainers` (0 service containers), and omit `SOFA_PREVIEW_URL_*`.
    - In `buildBootConfig()`: always set `devCommand: null`. For **`large` projects**, also set `setupCommand: null` (keeping planning desks fast and lightweight without heavy build/DB setup). For **`small` projects**, keep `project.setupCommand` so life projects can initialize notes/tools at their desk.
  - Keeps `project.secretName` (`envFrom`), `SOFA_CHEZMOI_REPO`, `SOFA_GATEWAY_SSH_PUBLIC_KEY`, SSH port `2222`, `restartPolicy: 'Always'`, `terminationGracePeriodSeconds: 30`, `hostUsers: false`, and `restricted` PSS.
- In `apps/api/src/github.ts`: no changes needed (`kind === 'desk'` already receives `write` for `branches`/`direct` repos and `read` for `read` repos, with `klabs` unconditionally denied; `boot.ts` already installs the `pre-push` guardrail on `branches` repos and leaves `direct` repos free to push to `defaultBranch`).

### 4. Internal Desk API (`:8082`, `apps/api/src/desk-routes.ts`)

Mounted in `createInternalApp()` under `/internal/desk` (strictly `:8082`, behind `authenticateWorkspace`; `404` on `:8080` and `:8081`). `AuthenticatedWorkspace` adds `projectId: string`. `ApiErrorCode` / `WorkspaceRefusalCode` adds `'CANNOT_MESSAGE_SELF'` and `'DESK_TASK_LIMIT_REACHED'`.

```mermaid
sequenceDiagram
  participant PI as Pi TUI (desk-tools.ts)
  participant AGENT as sofa-agent (/tmp/sofa-agent.sock)
  participant API as sofa-api (:8082 /internal/desk/*)
  participant PG as Postgres 18

  PI->>AGENT: { type: "desk-start-workspace", prompt: "..." }
  AGENT->>API: POST /internal/desk/workspaces\nAuthorization: Bearer <desk-token>
  API->>PG: authenticateWorkspace(tokenHash)\n(state IN starting|running)
  API->>API: audit middleware -> requireDesk (kind === 'desk' else 403)
  API->>PG: createWorkspace(project=desk.projectName, kind='task', maxOpenTasks=10)
  API->>API: audit log { deskWorkspaceId, workspaceKind, projectId, action, targetWorkspaceId, status }
  API-->>AGENT: 201 Workspace (state: queued)
  AGENT-->>PI: { ok: true, data: Workspace }
```

**Middleware order on `/internal/desk/*` (after `authenticateWorkspace`):**
1. **Audit middleware (outermost, wraps `requireDesk`):** initializes `action` (derived from method/route) and `targetWorkspaceId: null` (populated by route handlers only after a target is found/created in `desk.projectId`), awaits `next()`, and in `finally` writes `log.info('Desk action', { deskWorkspaceId: workspace.id, workspaceKind: workspace.kind, projectId: workspace.projectId, projectName: workspace.projectName, action, targetWorkspaceId, status: c.res.status })`. Logs `403` from non-desk pods and `404` on missing/cross-project targets with `targetWorkspaceId: null`, and never logs `prompt`, `text`, `lastOutput`, or tokens.
2. **`requireDesk` middleware:** if `c.get('workspace').kind !== 'desk'`, returns **`403 FORBIDDEN`** (`"Only a project desk can use this endpoint"`).

**Core desk workspace endpoints (every operation strictly scoped to `desk.projectId`):**

| Method & Path | Request | Behavior & Scoping Rules | Success | Errors |
| --- | --- | --- | --- | --- |
| `GET /internal/desk/workspaces` | optional `?includeArchived=true`, `?limit=<1..100>` (default `50`) | Lists up to `limit` workspaces `WHERE projectId = desk.projectId` (excluding `archived` unless `?includeArchived=true`), ordered `createdAt DESC, id DESC`, alongside `total` matching rows in the project. Invalid `limit` -> `400 VALIDATION_ERROR`. | `200` `DeskWorkspaceListResponse` (`{ workspaces, total }`) | `400`, `401`, `403` |
| `GET /internal/desk/workspaces/:idOrName` | — | Loads workspace by UUID/name **filtered by `projectId = desk.projectId`** (missing or other project -> identical `404 NOT_FOUND`). Loads `lastOutput`, the 20 most recent `Message` rows (returned oldest-first), and `totalMessages`. | `200` `DeskWorkspaceDetail` | `401`, `403`, `404` |
| `POST /internal/desk/workspaces` | `DeskStartWorkspaceRequest` | Rejects unknown fields (`strictObject`), forces `project = desk.projectName` and `kind = 'task'`, calls `WorkspaceManager.create()` with `maxOpenTasks: 10`. Respects `Settings.paused`, `Project.paused`, open-task cap (`10`), and slot limits. | `201` `Workspace` | `400`, `401`, `403`, `409 SOFA_PAUSED \| PROJECT_PAUSED \| WORKSPACE_ALREADY_EXISTS \| DESK_TASK_LIMIT_REACHED` |
| `POST /internal/desk/workspaces/:idOrName/messages` | `CreateWorkspaceMessageRequest` | Calls `WorkspaceManager.sendMessage(idOrName, text, { projectId: desk.projectId, senderWorkspaceId: desk.id })`: SQL filters `projectId` before `FOR UPDATE` (missing or other project -> `404`), rejects self (`409 CANNOT_MESSAGE_SELF`) and `job`/`triage`/unrunnable states (`409 WORKSPACE_NOT_MESSAGEABLE`) before pause checks, stores `Message` (`source: 'user'`), and wakes `asleep`/`sleeping` target via `continueWaking()`. | `201` `DeskSendMessageResponse` (`{ message, workspaceState }`) | `400`, `401`, `403`, `404`, `409 SOFA_PAUSED \| PROJECT_PAUSED \| WORKSPACE_NOT_MESSAGEABLE \| CANNOT_MESSAGE_SELF` |
| `POST /internal/desk/workspaces/:idOrName/wake` | — | Calls `WorkspaceManager.wake(idOrName, { projectId: desk.projectId })`: SQL filters `projectId` before `FOR UPDATE` (missing or other project -> `404`), rejects `job`/`triage`/unrunnable states (`409 WORKSPACE_NOT_WAKEABLE`) before pause checks, respects pause switches, and wakes `asleep`/`sleeping` target via `continueWaking()`. | `200` `Workspace` | `401`, `403`, `404`, `409 SOFA_PAUSED \| PROJECT_PAUSED \| WORKSPACE_NOT_WAKEABLE` |

- **Explicitly absent:** No `DELETE`, no project mutation, no global settings, no pause/resume, no preview tokens, and no inbox routes exist on `:8082`.
- **Phased schedule endpoints (`INF-73` integration):** Once `INF-73`'s `ScheduleManager` (already designed with optional `projectId` scoping) merges, `createDeskRoutes` accepts an optional `schedules?: ScheduleManager` and mounts `GET /schedules`, `POST /schedules`, `PUT /schedules/:id`, `DELETE /schedules/:id`, and `POST /schedules/:id/{pause,resume,run}` — each pinned to `{ projectId: desk.projectId }` (with cross-project IDs returning `404`) and paired with desk tools (`sofa_list_schedules`, `sofa_create_schedule`, `sofa_update_schedule`, `sofa_delete_schedule`, `sofa_manage_schedule`) using the exact same UDS RPC pattern.

### 5. Pod Runtime, UDS Protocol & Pi Desk Tools (`packages/pod`)

**1. One-shot `output` message & `lastOutput` capture (`pi-bridge.ts`, `protocol.ts`, `agent-connection.ts`, `agent.ts`, `workspace-store.ts`):**
- In `protocol.ts` & `agent-connection.ts`: add a dedicated one-shot message `{ type: 'output', text: string, primary?: boolean }` to `AgentMessage` / `AgentMessageSchema` (separate from persistent `TabState`, so socket reconnect never replays stale output) and `connection.sendOutput(text, isPrimary)` in `AgentConnection`.
- In `pi-bridge.ts`:
  - Reset `lastAssistantText = undefined` on `before_agent_start` (and on `session_start`/`session_shutdown`).
  - On `message_end` (`event.message.role === 'assistant'`), extract concatenated text blocks from `event.message.content`, strip `\0`, trim, and cap with `.slice(0, MAX_LAST_OUTPUT_LENGTH).replace(/[\uD800-\uDBFF]$/, '').trimEnd()`.
  - On `agent_settled`: if `!event.aborted && lastAssistantText`, emit one-shot `connection?.sendOutput(lastAssistantText, isPrimary)` and clear `lastAssistantText` (not sent on aborted turns or intermediate tool-calling turns).
- In `agent.ts`:
  - On receiving `{ type: 'output', text, primary }`: accept when `primary === true` OR when no connected tab in `this.tabs` has `primary === true`. Store `this.latestOutput = text`, increment `this.outputSeq`, and call `this.wait.abort()` immediately so `reportForever` sends the update right away (after `debounceMs`, never waiting 60 s for the next heartbeat).
  - Include `lastOutput` in `POST /internal/report` ONLY while `outputSeq > reportedOutputSeq`, advancing `reportedOutputSeq` after `sendReport` succeeds so subsequent 60 s heartbeats omit `lastOutput`.
- In `recordReport()` (`workspace-store.ts`): update `Workspace.lastOutput` only when `report.lastOutput !== undefined`.
- Non-interactive `job`/`triage` pods (`pi --print`) do not run `pi-bridge` in TUI mode and leave `Workspace.lastOutput` as `null`.

**2. Per-call desk UDS RPCs (`protocol.ts`, `agent.ts`, `agent-connection.ts`):**
- Extend `AgentMessage` / `AgentMessageSchema` with five desk RPCs:
  - `{ type: 'desk-list-workspaces', includeArchived?: boolean, limit?: number }`
  - `{ type: 'desk-get-workspace', workspace: string }`
  - `{ type: 'desk-start-workspace', name?: string, prompt: string }`
  - `{ type: 'desk-send-message', workspace: string, text: string }`
  - `{ type: 'desk-wake-workspace', workspace: string }`
- `sofa-agent` validates every incoming desk RPC with Zod (`AgentMessageSchema`, including `WorkspaceRefSchema` for `workspace`, `DeskStartWorkspaceRequestSchema` for start args, `CreateWorkspaceMessageRequestSchema` for message text, and `1..100` integer bounds for `limit`), returning structured `{ ok: false, code, message }` validation errors on invalid payloads without making upstream HTTP calls or mutating `this.tabs` / `this.onChange()`.
- Valid RPCs are forwarded to `${apiUrl}/internal/desk/...` with `Authorization: Bearer ${token}` (`10 s` timeout), responses are validated with `@sofa/contract` schemas (`DeskWorkspaceListResponseSchema`, `DeskWorkspaceDetailSchema`, `WorkspaceSchema`, `DeskSendMessageResponseSchema`), and `sofa-agent` replies `{ ok: true, data }` or `{ ok: false, code, message }`.
- `requestDeskRpc(socketPath, request, { signal, timeoutMs = 15_000 })` in `agent-connection.ts` (Zod-free) opens a short-lived Unix socket per call (mirroring `requestGitCredential()`), allowing parallel tool calls with zero interference with `pi-bridge`'s persistent tab socket and honoring Pi's `AbortSignal`.

**3. Native Pi desk extension (`packages/pod/src/desk-tools.ts`, wired in `pi-bridge.ts`, built in `packages/pod/build.ts`):**
- Inside `pi-bridge.ts`'s `session_start` handler (after `if (ctx.mode !== 'tui' || env.PI_SESSION_ID) return;`), compute `isDesk = env.SOFA_WORKSPACE === '1' && env.SOFA_WORKSPACE_KIND === 'desk'` (reset to `false` on `session_shutdown`). Register desk tools ONLY when `isDesk` is true (guarded by a per-extension boolean so `/new` does not double-register, while `/reload` creates a fresh extension instance and re-registers cleanly):
  - Never loads on Nathan's Mac (`SOFA_WORKSPACE` unset; `sofa-bridge.js` absent).
  - Never loads in `task`, `job`, or `triage` workspaces (`SOFA_WORKSPACE_KIND !== 'desk'`).
  - Never loads in subagents (`ctx.mode !== 'tui'` or `PI_SESSION_ID` set), preventing background subagents from spawning or messaging workspaces autonomously.
- In `before_agent_start`, inside `if (!connection) return;`, gate `event.systemPromptOptions.sections.sofa_desk` on the exact same `isDesk` flag so subagents inside a desk pod NEVER receive the desk prompt section. The section identifies the workspace as the project desk for `SOFA_PROJECT_NAME` on the project's default branch(es) (without assuming a single `SOFA_DEFAULT_BRANCH` env var), lists the 5 `sofa_*` tools, and states the same-project read/start/message boundaries (leaving `sections.project_instructions` untouched).
- **Packaging (`packages/pod/package.json` & `packages/pod/build.ts`):**
  - Pin `typebox` (`1.3.27`, matching `@earendil-works/pi-coding-agent` `1.11.0`) in `packages/pod/package.json` `devDependencies`.
  - Split `'pi-bridge/index': 'src/bin/pi-bridge.ts'` into its own `build()` call in `packages/pod/build.ts` with `external: ['typebox', '@earendil-works/pi-ai', '@earendil-works/pi-coding-agent', '@earendil-works/pi-tui']` so Pi resolves `typebox` from its host runtime while keeping `init-workspace`/`prepare`/`boot`/`sofa-agent` bundled cleanly. Keep `desk-tools.ts`, `agent-connection.ts`, and `pi-bridge.ts` completely Zod-free (`@sofa/contract/limits` + `import type` only).
- **Bounded tool text formatting in `desk-tools.ts`:** Cap formatted opening `prompt` (`1_000` chars), per-message text excerpts (`1_000` chars each), and total formatted tool text output (`16_000` chars) with explicit truncation markers (`... [truncated]`), keeping LLM context bounded even on long prompts or busy projects.

| Pi Tool | TypeBox Parameters | `promptSnippet` & Behavior |
| --- | --- | --- |
| `sofa_list_workspaces` | `{ includeArchived?: boolean, limit?: number }` | Required `promptSnippet`. Calls `desk-list-workspaces`. Formats a bounded list of workspaces in this project (`name`, `kind`, `state`, `agentState`, `branches`, `waitingFor`, `failureReason`, `lastActiveAt`) + showing `N of total` when truncated + structured `details: { workspaces, total }`. |
| `sofa_get_workspace` | `{ workspace: string }` | Required `promptSnippet`. Calls `desk-get-workspace`. Formats state, branches, capped opening `prompt`, `lastOutput` (latest settled assistant reply), and up to 20 recent `messages` (each capped, marking pending vs delivered, plus `totalMessages`) + `details`. |
| `sofa_start_workspace` | `{ prompt: string, name?: string }` | Required `promptSnippet`. Calls `desk-start-workspace`. Starts a `task` workspace in this project on its own branch (`sofa/<name>`). Returns name, state (`queued`), and branches + `details`. |
| `sofa_send_message` | `{ workspace: string, text: string }` | Required `promptSnippet`. Calls `desk-send-message`. Queues a follow-up message to the target workspace's first Pi tab and wakes it if `asleep`/`sleeping`. Returns `{ message, workspaceState }` summary + `details`. |
| `sofa_wake_workspace` | `{ workspace: string }` | Required `promptSnippet`. Calls `desk-wake-workspace`. Wakes an `asleep`/`sleeping` workspace in this project without sending a message. Returns updated state + `details`. |

- Tool errors (`{ ok: false, code, message }`) throw `new Error(`${code}: ${message}`)` so Pi returns an error tool result to the model cleanly (e.g., explaining `SOFA_PAUSED`, `PROJECT_PAUSED`, `DESK_TASK_LIMIT_REACHED`, `NOT_FOUND`, or `WORKSPACE_NOT_MESSAGEABLE`).

### 6. CLI & `Alt+s` Picker (`apps/cli`)

| Command | Behavior |
| --- | --- |
| `sofa desk <project> [--ssh] [--no-attach] [--json]` | Rejects `--ssh` whenever `--no-attach` or `--json` is set. Calls `POST /v1/projects/${encodeURIComponent(project)}/desk` with no body (with `.`/`..` guard), upserts the workspace into `workspacesCache`. With `--json`, prints JSON and exits. With `--no-attach`, prints a neutral summary (`Desk <name>`, `State`, `Project`, `Branch`es — not `Created workspace`, since the desk may have existed or woken) and exits. Otherwise checks `unattachableReason(workspace)` first (failing cleanly with `failureReason` if `failed`) and calls `attachWorkspace({ workspace: workspace.name, useSsh }, terminal)`. |

- **`Alt+s` picker (`agent-tmux`):** Zero changes required. Because `sofa ls --tsv` already includes desks (`kind: 'desk'`, name `<project>-desk`), desks appear in `Alt+s` by urgency, deduplicate `☁ <project>-desk` wrappers, attach on `Enter`, and sleep on `Ctrl+d`.

## Failure Modes & Security Invariants

| Scenario | Enforced Behavior |
| --- | --- |
| Non-desk pod (`task`/`job`/`triage`) calls `/internal/desk/*` directly | `requireDesk` returns `403 FORBIDDEN`; audit middleware logs `status: 403`, `workspaceKind`, `targetWorkspaceId: null`; tool never registered in Pi (`SOFA_WORKSPACE_KIND !== 'desk'`). |
| Desk calls `GET`/`POST .../messages`/`POST .../wake` with another project's workspace ID or name | SQL filters by `projectId = desk.projectId` before `FOR UPDATE` -> identical `404 NOT_FOUND` (zero cross-project existence leak or lock contention); audit middleware logs `status: 404, targetWorkspaceId: null`. |
| Desk passes `{ project: "other", prompt: "..." }` to `POST /internal/desk/workspaces` | `DeskStartWorkspaceRequestSchema` (`z.strictObject`) rejects unknown `project` field with `400 VALIDATION_ERROR`; server always uses `desk.projectId`. |
| Prompt-injected or looping desk spawns unbounded task pods | `POST /internal/desk/workspaces` caps open (`state <> 'archived'`) tasks at `10` per project (`409 DESK_TASK_LIMIT_REACHED`), enforced transactionally under `Project FOR NO KEY UPDATE`. |
| Desk tries to delete a workspace, edit project YAML, change settings, or reach `:8081` | No delete/project/settings routes on `:8082`; `CiliumNetworkPolicy/sofa-workspaces` blocks `:8081`. |
| Desk tries to message itself | `POST /internal/desk/workspaces/<desk>/messages` rejects with `409 CANNOT_MESSAGE_SELF` before pause checks. |
| Desk tries to message or wake a `job` or `triage` workspace | Rejected with `409 WORKSPACE_NOT_MESSAGEABLE` / `409 WORKSPACE_NOT_WAKEABLE` before pause checks; `GET` inspection still works (`lastOutput: null` for `pi --print` pods). |
| Global or project pause (`INF-78`) is active | `sofa desk` still attaches to an already-`running` desk, but creating/waking a desk, `sofa_start_workspace`, `sofa_wake_workspace`, and `sofa_send_message` to an `asleep`/`sleeping` target return `409 SOFA_PAUSED` / `409 PROJECT_PAUSED`. |
| Two concurrent `sofa desk <project>` calls when no desk exists | `Project FOR NO KEY UPDATE` + `Workspace_one_open_desk_per_project` partial unique index guarantee one desk row; both callers receive the same desk (`201` + `200`). |
| Desk archived (`sofa rm`), then `sofa desk <project>` called again | Partial unique index allows the new desk; name collision with archived `<project>-desk` automatically suffixes `-<4hex>`. |
| Desk token revoked mid-tool-call (sleep, crash, or `rm`) | `authenticateWorkspace` returns `401 UNAUTHORIZED`; `sofa-agent` returns structured error to Pi tool. |
| Desk pod pushes on `access: 'branches'` vs `access: 'direct'` | `branches`: `boot.ts` installs `pre-push` hook blocking `defaultBranch` (GitHub branch protection enforces server-side). `direct`: commits/pushes to `defaultBranch` allowed (life project notes). `read`: read-only GitHub token. |
| Preview request hits a desk's `previewToken` or `/urls` | `selectPreviews()` returns `previews: []` for `kind === 'desk'`, blocking both `/urls` and `public-server.ts` from one place. |

## Key Decisions & Assumed Defaults

**Decisions:**
- **Native Pi tools in `packages/pod` over `/tmp/sofa-agent.sock` -> `:8082/internal/desk/*` (instead of waiting for Metorial Outpost MCP or publishing to `nat-e/pi-extensions`):** Ships desks immediately without blocking on Phase 0 Test 4 / `INF-70`, keeps `SOFA_WORKSPACE_TOKEN` completely out of Pi's environment and config, keeps `@sofa/contract` and `sofa-agent` version-locked in one repo, and never pollutes Nathan's Mac. When `INF-70` lands later, Metorial focuses cleanly on third-party SaaS tools while Sofa's private workspace tools stay local-UDS-proxied and token-free.
- **No request body on `POST /v1/projects/:name/desk`:** Matches `/wake` and `/sleep` cleanly without a one-off `OpenDeskRequestSchema`.
- **Small vs large project desks:** Every desk runs as `small` (`1Gi` RAM, `5Gi` PVC, 0 services, 0 previews, `devCommand: null`, `preparedRunId: null`) and is exempt from `maxLargeWorkspaces` and `project.maxWorkspaces`. **`large` project desks** also strip `setupCommand` so code/app desks stay fast (~3 s boot) planning pods that never burn 1 of `kflix`'s 4 `large` slots. **`small` project desks** keep `setupCommand` so life projects can initialize notes/tools at their desk.
- **Desk spawn safety cap (`10` open tasks per project):** Caps `POST /internal/desk/workspaces` at `10` open (`state <> 'archived'`) tasks per project (`409 DESK_TASK_LIMIT_REACHED`) so a prompt-injected or looping desk can never spawn unbounded task pods even on `small` projects with `maxWorkspaces: null`.
- **Inspecting workspaces via DB `lastOutput` (one-shot `output` message <= `4_000` chars on non-aborted `agent_settled`) + recent `messages` instead of Kubernetes `pods/log`:** Interactive `task` pods run Pi inside tmux (so `pods/log` doesn't contain Pi's chat anyway), works for `asleep` and 0-repo workspaces, and requires zero new Kubernetes RBAC (`pods/log`). Non-interactive `job`/`triage` pods (`pi --print`) leave `lastOutput: null`.
- **Desk-created/woken work respects `Settings.paused` & `Project.paused`, and desk messages use `source: 'user'`:** Matches `INF-78` (pause is a single global/project stop switch) while keeping human-directed desk messages separate from unattended webhook wake loops (`autoWakesInARow`).
- **`sofa desk <project>` does not auto-retry a `failed` desk:** Surfaces `failureReason` clearly so Nathan chooses `sofa retry` (preserving PVC) or `sofa rm` (fresh desk).
- **Strictly `desk`-only `/internal/desk/*` and TUI-only (non-subagent) tool + prompt registration:** Minimizes blast radius; task/job/triage pods and background subagents cannot list, spawn, or message workspaces.

**Assumed defaults:**
- **Desk name format:** `<project-slug>-desk` (falling back to `<project-slug>-desk-<4hex>` if taken by an archived workspace).
- **`lastOutput` cap:** `4_000` chars; `GET /internal/desk/workspaces` `?limit=` default `50` (max `100`); recent messages in `sofa_get_workspace`: latest `20` (oldest-first) plus `totalMessages`; `desk-tools.ts` formatted text caps: `1_000` chars per prompt/message excerpt, `16_000` chars total output.
- **Per-call desk RPC timeout:** `10 s` in `sofa-agent` -> `:8082`, `15 s` in `desk-tools.ts` -> `/tmp/sofa-agent.sock`.
- **`INF-73` schedule tools:** Phased into `createDeskRoutes` via optional `ScheduleManager` injection so INF-72 lands cleanly regardless of merge order with INF-73.

## Acceptance Criteria (Test Gate)

**Automated checks & Vitest + Postgres 18 tests (`nat-e/sofa`, `pnpm check`, `pnpm test`, `pnpm build`):**
- [ ] **Migration & schema:** `prisma db migrate --no-advance-ref` and `prisma db verify` pass on Postgres 18 using wire naming (`name: "Workspace_one_open_desk_per_project"`); SQL test confirms the partial unique index rejects a second open `kind = 'desk'` row for the same `projectId`, permits multiple `task`/`job` rows, and permits a new `desk` after the prior one is `archived`.
- [ ] **Private `POST /v1/projects/:name/desk` & lifecycle (Postgres 18 + fake `WorkspaceCluster`):**
  - Creates a `desk` (`201`, no request body) with `branch = repo.defaultBranch` on every repo, `size = 'small'` even for `large` projects, and `<project>-desk` naming; concurrent calls return the single desk (`201` + `200`).
  - Re-calling returns `200` on `running`/`queued`/`starting`/`failed`/`proposed` (preserving `running` even while paused; not auto-retrying `failed`), wakes `asleep`/`sleeping` (`200`, or `409` when paused), and after `DELETE` creates a fresh desk with `-<4hex>` fallback on name collision.
  - `fillSlots()` starts a `desk` for a `large` project even when `large` slots are at `4/4` and `project.maxWorkspaces` is reached, **and** a running `desk` does NOT consume `project.maxWorkspaces` for a queued `task` (e.g., `maxWorkspaces: 1` with a running `desk` still promotes a queued `task` to `starting`).
  - `selectPreviews()` returns `previews: []` for `kind === 'desk'` in both `findWorkspacePreviews()` (`/urls`) and `findWorkspaceByPreviewToken()` (`public-server.ts`).
  - `findStartingWorkspace()` returns `preparedRunId: null`; `buildPvc()` and `buildPod()` defensively enforce `effectiveSize()` (`small`) and `preparedRunId = null`, set `SOFA_WORKSPACE_KIND` and `sofa.k-labs.io/kind`, omit services/`devCommand`/preview URLs, strip `setupCommand` on `large` projects, and keep `setupCommand` on `small` projects.
- [ ] **Internal `/internal/desk/*` security & behavior (Postgres 18):**
  - Unauthenticated / revoked / `sleeping` token -> `401`.
  - Valid `task`, `job`, and `triage` tokens -> `403 FORBIDDEN` on every `/internal/desk/*` endpoint, and audit middleware logs `status: 403`, `workspaceKind`, and `targetWorkspaceId: null`.
  - Cross-project isolation: Watch Club desk calling `GET /workspaces` sees zero rows from another project and respects `?limit=` + `total` (rejecting invalid `limit` with `400`); calling `GET /:other`, `POST /:other/messages`, or `POST /:other/wake` returns `404` (indistinguishable from nonexistent IDs, without locking the foreign row) and audit logs `status: 404, targetWorkspaceId: null`; `POST /workspaces` rejects `{ project: "other", prompt: "x" }` with `400` and always creates a `task` in Watch Club.
  - Desk spawn safety cap: creating a 11th open task from a desk returns `409 DESK_TASK_LIMIT_REACHED` (even when `project.maxWorkspaces` is `null`), and archiving one task allows creating another.
  - Self-messaging returns `409 CANNOT_MESSAGE_SELF` (before pause checks); messaging/waking a `job`/`triage` returns `409` (before pause checks); messaging an `asleep`/`sleeping` task wakes it (respecting pause switches with `409`) and returns `DeskSendMessageResponse` (`{ message, workspaceState }`); `GET /:idOrName` returns `lastOutput` (updated via `POST /internal/report`, rejecting empty/`null` values, preserved across heartbeats and sleep, `null` for `job`/`triage`) plus up to 20 chronological `messages` and `totalMessages`.
  - Audit logs record `deskWorkspaceId`, `workspaceKind`, `projectId`, `action`, `targetWorkspaceId`, and `status`, and never include prompts, message text, `lastOutput`, or tokens.
  - Desk routes return `404` on `:8080` and `:8081`; no `DELETE`, project edit, or settings routes exist on `:8082`.
- [ ] **Pod runtime, Pi desk tools & CLI (`packages/pod`, `apps/cli`):**
  - `packages/pod/build.ts` builds `pi-bridge/index` in its own `build()` call with `typebox` externalized (`typebox` pinned in `devDependencies`), and `pi-bridge/index.js` does not bundle Zod.
  - `sofa-agent` handles one-shot `output` messages (preferring primary tab, falling back only when no primary tab is connected, aborting `this.wait` immediately for prompt reporting) and all 5 `desk-*` RPCs without mutating `this.tabs`, validates payloads/refs with Zod returning structured errors on invalid inputs, and validates upstream responses with `@sofa/contract` schemas.
  - `pi-bridge` resets buffered text on `before_agent_start`, emits one-shot `{ type: 'output', text, primary? }` on non-aborted `agent_settled` (surrogate-safely capped at `4_000` chars, NUL-stripped), registers all 5 `sofa_*` tools (each with `promptSnippet` and bounded formatted text output with truncation markers) + `sections.sofa_desk` ONLY when `ctx.mode === 'tui' && !PI_SESSION_ID && SOFA_WORKSPACE=1 && SOFA_WORKSPACE_KIND=desk`, and never registers tools or injects `sections.sofa_desk` in `task`/`job`/`triage`, subagents (even inside a desk pod), or non-Sofa environments.
  - `sofa desk <project>` tests cover create+attach, existing+attach, `--ssh`, `--no-attach` (neutral `Desk <name>` formatting), `--json`, rejecting `--ssh` with `--no-attach` or `--json`, `failed` desk refusal with `failureReason`, cache upsert, and `.`/`..` guard.

**Live end-to-end verification on `klabs-kflix-2770800`:**
- [ ] **Workspace image smoke test (`scripts/workspace-smoke-test.sh`):** boots a `SOFA_WORKSPACE_KIND=desk` container in TUI mode against the fake control plane whose `/chat/completions` endpoint emits a `sofa_list_workspaces` tool call; verifies Pi loads `sofa-bridge.js` with zero extension errors, keeps `SOFA_WORKSPACE_TOKEN` out of Pi's env, executes `sofa_list_workspaces` over `/tmp/sofa-agent.sock`, causes the fake API to receive `GET /internal/desk/workspaces` with `Authorization: Bearer <desk-token>`, and finishes its turn cleanly.
- [ ] **Live project desk & follow-up E2E:** run `sofa desk watch_club` -> attaches to `watch-club-desk` (`small` pod, 0 services, on `main`, `pre-push` hook protecting `main`); ask Pi to start a task -> `sofa_start_workspace` creates a `task` workspace on `sofa/<name>`; wait for it to finish and sleep -> ask desk how it went (`sofa_get_workspace` shows `lastOutput` and status) and ask desk to send a follow-up (`sofa_send_message` wakes the sleeping task and delivers the message to its first Pi tab).
- [ ] **Cross-project & privilege check:** from inside `watch-club-desk`, verify `sofa_list_workspaces` / `sofa_get_workspace` / `sofa_send_message` cannot see or touch a second project's workspaces, and verify a `task` pod has no `sofa_*` tools and receives `403` from `:8082/internal/desk/workspaces`.

**High-risk areas (human diff check required):** audit middleware + `requireDesk` & SQL `projectId` scoping in `apps/api/src/desk-routes.ts` and `workspace-store.ts`, wire-named partial unique index migration SQL, `openDesk()` and `maxOpenTasks` concurrency/locking, `SOFA_WORKSPACE_TOKEN` never entering Pi's env, subagent gating of desk tools + `sections.sofa_desk`, and audit/alert logging never leaking prompts, message text, or `lastOutput`.
