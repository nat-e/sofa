# Give each project a desk that can start and follow work

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-72](https://linear.app/kotor/issue/INF-72/give-each-project-a-desk-that-can-start-and-follow-work)

Revised while it was built, as [INF-81](2026-12-26-inf-81-project-resources.md) removed the sizes of projects and the pause of all of Sofa.

## Goal & Outcome

Give every project one long-lived **desk** workspace (`kind: 'desk'`) on its default branch for questions, planning, and life projects—opened, created, or woken in a single command (`sofa desk <project>`). From a desk, Pi can list and inspect workspaces in its own project (including their latest assistant reply and message history), start new task workspaces on their own branches, wake sleeping tasks, and send follow-up messages even while a target workspace is asleep—through MCP tools that Metorial gives to it like any other tool, and without touching another project, deleting workspaces, or editing project settings.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Prisma 8 schema & migration (`apps/api/src/prisma/contract.prisma`):**
    - Add a partial unique index on `Workspace(projectId)` where `kind = 'desk' AND state <> 'archived'` (using Prisma 8 wire naming `name: "Workspace_one_open_desk_per_project"`) enforcing at most one open desk per project.
    - Add nullable `Project.deskToolsUrl` (`String?`).
    - Add nullable `Workspace.lastOutput` (`String?`) so interactive workspaces report their latest settled assistant reply excerpt (<= `4_000` chars) for desks to inspect even after a task falls asleep.
  - **Shared contract (`packages/contract`):**
    - Add `fitsResources()` to `resources.ts`, the only module that parses quantities.
    - Add `MAX_LAST_OUTPUT_LENGTH = 4_000` to `limits.ts` (keeping `pi-bridge` and `agent-connection.ts` Zod-free).
    - Add optional `lastOutput` (`TextSchema.trim().min(1).max(MAX_LAST_OUTPUT_LENGTH).optional()`, non-nullable) to `WorkspaceReportSchema` (`workspace.ts`).
    - Add `workspace-tools.ts`: the name, description and Zod input of each workspace tool, shared by the Outpost and the provider in Metorial.
    - Add an optional `deskToolsUrl` to the project's config, answer, YAML and template (`project.ts`, `project-yaml.ts`) and to `project-store.ts`, wherever `writeToolsUrl` is. Raise `MIN_CLI_VERSION`: an older `sofa project edit` would erase it.
  - **Control plane (`apps/api`):**
    - Private `:8081` endpoint `POST /v1/projects/:name/desk` (no request body, matching `/wake` and `/sleep`; atomic get-or-create-or-wake for the project's single open desk, with `branch: repo.defaultBranch` on every repo and `<project>-desk` naming with collision fallback).
    - Desk resource sizing & isolation in `workspace-store.ts` and `workspace-manifests.ts`: a `desk` always gets the same small resources (requests `100m` CPU and `128Mi`, limit `1Gi`, disk `5Gi`), whatever `project.resources` says, is exempt from `project.maxWorkspaces`, skips `preparedRunId`, omits service containers, `devCommand`, and preview URLs (enforced centrally in `previewsOf()` for both `/urls` and `public-server.ts`), keeps `setupCommand` only for projects that fit in a desk, exposes `SOFA_WORKSPACE_KIND` on all workspace pods, and labels pods/PVCs with `sofa.k-labs.io/kind`.
    - MCP tools (`apps/api/src/workspace-tools.ts`), which the Outpost of `INF-70` answers itself: `workspace_list`, `workspace_read`, `workspace_start`, `workspace_message` and `workspace_wake`, and five `schedule_*` tools for the schedules of `INF-73`. Each is scoped to the caller's project in SQL, and logged without its content. None starts a task in a project with `10` open ones (`DESK_TASK_LIMIT_REACHED`).
    - Their definition in Metorial: a custom provider called `sofa-workspaces`, which a script in `packages/metorial` publishes from `packages/contract`.
    - The Outpost picks a workspace's endpoint in Metorial from its kind: `triage` uses `readToolsUrl`; a `desk` uses `deskToolsUrl`, else `writeToolsUrl`, else `readToolsUrl`; the other kinds use `writeToolsUrl`, else `readToolsUrl`. Pods still only connect to the Outpost.
    - Update `recordReport()` to persist `lastOutput` only when supplied on a report (never overwriting on heartbeats where it is omitted).
  - **Pod runtime (`packages/pod`):**
    - Extend `sofa-agent` (`/tmp/sofa-agent.sock`) with one-shot `output` reports, tracked separately from Pi `tabs`.
    - Capture the final assistant reply excerpt on non-aborted `agent_settled` in `pi-bridge.ts` and send a dedicated one-shot `{ type: 'output', text, primary? }` message through `sofa-agent` -> `POST /internal/report`.
    - Add a short system-prompt section that tells Pi it's the project's desk, only for `SOFA_WORKSPACE_KIND=desk`. The tools describe themselves.
  - **CLI (`apps/cli`):**
    - Add `sofa desk <project> [--ssh] [--no-attach] [--json]` (opens/creates/wakes the project's desk, rejects `--ssh` with `--no-attach` or `--json`, updates `workspacesCache`, prints neutral summary on `--no-attach`, and attaches via `attachWorkspace` otherwise).
- **Out of scope:**
  - `nat-e/klabs` manifests, RBAC, or Cilium policy changes (workspace pods already reach `:8082`, gateway already forwards `/v1/*`, and `pods/log` RBAC is not needed).
  - `nat-e/pi-extensions` changes: Pi already gets its tools from the Outpost.
  - `chezmoi` / `agent-tmux` changes (`sofa ls --tsv` already emits `kind` and `<project>-desk` names, so desks automatically appear in `Alt+s` with attach on `Enter` and sleep on `Ctrl+d`).
  - The Outpost itself and tools of other services (`INF-70`), which this needs first, and Metorial skills (`INF-71`).
  - Triage `workspace_propose` (`INF-76`).
  - Giving desks destructive or admin actions (`rm`, `sleep`, project edits, global settings, pause/resume).

## Architecture & Boundaries

```mermaid
flowchart LR
  CLI["sofa CLI\nsofa desk &lt;project&gt;"] -->|"Tailscale HTTPS"| PRIV["apps/api (:8081)\nPOST /v1/projects/:name/desk"]

  subgraph cp ["apps/api (Node 26, ns: sofa)"]
    PRIV --> WMGR["WorkspaceManager\nopenDesk · create · wake · sendMessage"]
    INT["internal-app.ts (:8082)\nreports · messages"]
    OUT["Outpost (INF-70)\nworkspace-tools.ts answers workspace_*"]
    OUT --> WMGR
    OUT --> WSTORE["workspace-store.ts\nprojectId-scoped queries + row locks"]
    INT --> WSTORE
    OUT --> SMGR["ScheduleManager (INF-73)"]
    WMGR --> WSTORE
  end

  PG[("Postgres 18\nWorkspace (partial unique desk)\nWorkspaceBranch · Message")]
  K8S["K8s API\nns: sofa-workspaces"]

  subgraph desk_pod ["Desk Pod ws-&lt;id&gt; (kind: desk, 1Gi, 0 services, default branch)"]
    PI["Pi TUI (pi-bridge)"]
    AGENT["sofa-agent\n(/tmp/sofa-agent.sock 0600)"]
    PI <-->|"tab state, output"| AGENT
  end

  subgraph task_pod ["Task Pod ws-&lt;other&gt; (same project)"]
    TPI["Pi TUI (pi-bridge)"] <--> TAGENT["sofa-agent\nreports state + one-shot output,\npolls /internal/messages"]
  end

  MET["Metorial\ndefines the tools, and who gets them"]
  OUT <-->|"list of tools"| MET
  PI -->|"MCP"| OUT
  WSTORE --> PG
  WMGR --> K8S
  K8S -.-> desk_pod
  K8S -.-> task_pod
  AGENT -->|"Bearer desk token\n/internal/report · /messages"| INT
  TAGENT -->|"Bearer task token\n/internal/report · /messages"| INT
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `packages/contract` (`workspace-tools.ts`, `workspace.ts`, `project.ts`, `limits.ts`) | Definitions of the tools, `deskToolsUrl`, `MAX_LAST_OUTPUT_LENGTH`, optional non-nullable `lastOutput` on `WorkspaceReportSchema` | Accept a `project` or `kind` in a tool's input; import Node/HTTP/Prisma |
| `apps/api/src/workspace-store.ts` & `workspace-manager.ts` | Atomic `openDesk()` (`Project FOR NO KEY UPDATE` + open desk `FOR UPDATE` + partial unique index), `previewsOf()` zero-preview rule for desks, `findProjectWorkspaceDetail()`, `changeWorkspace()` with SQL `projectId` filter before `FOR UPDATE`, desk open-task cap (`10`), `lastOutput` persistence in `recordReport()` | Expose cross-project rows, `tokenHash`, or `previewToken`; lock cross-project rows; let a desk consume `project.maxWorkspaces` |
| Metorial | Which agents get `sofa-workspaces`, and which of its tools | See a call or its answer |
| `apps/api/src/workspace-tools.ts` | Answering the tools' calls for the workspace that the Outpost identified, bounded text answers, one log line per call | Log prompts, message text, `lastOutput` or tokens; offer deletion, project edits, settings or pauses |
| `apps/api/src/workspace-manifests.ts` | Setting `SOFA_WORKSPACE_KIND` & `sofa.k-labs.io/kind`, `projectOfKind()`, which gives `buildPvc()` and `buildPod()` the project as a desk gets it: `DESK_RESOURCES`, 0 services, no `devCommand`, no preview URLs, and `setupCommand` only if the project fits in a desk | Clone prepared copies into a `5Gi` desk PVC, start project services on a desk, or run the `setupCommand` of a project that needs more than a desk has |
| `packages/metorial` | The function that lists the tools in Metorial, and the script that publishes it | Answer a call, or run in Sofa
| `packages/pod` (`protocol.ts`, `agent.ts`, `agent-connection.ts`, `pi-bridge.ts`) | One-shot `output` messages in `sofa-agent`, `lastOutput` capture on non-aborted `agent_settled`, the desk's prompt section | Register tools; bundle Zod into `pi-bridge`/`agent-connection` |
| `apps/cli` (`cli.ts`, `api.ts`, `workspaces.ts`) | `sofa desk <project> [--ssh] [--no-attach] [--json]`, flag validation, cache upsert, neutral `--no-attach` output, handoff to `attachWorkspace()` | Talk to Kubernetes directly or auto-retry a failed desk silently |

**Dependency direction:** `apps/api`, `apps/cli`, and `packages/pod` depend only on `packages/contract`. Pods depend on nothing new.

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
  queued --> starting: slot free\n(1Gi, 0 services, no prepared copy)
  starting --> running: ready=true (Pi TUI)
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

Migration `add_project_desks` adds the nullable `Project.deskToolsUrl`, and makes two additive changes to `model Workspace` (using verified Prisma 8.0.1 wire-named partial unique index syntax so `prisma db verify` passes without triggering `PN_EXACT_NAME_BODY_COMPARISON`):

```prisma
// Added to model Project:
/// The tools of its desk, or the write tools when null.
deskToolsUrl     String?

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

Additive, with a higher `MIN_CLI_VERSION`:

- **`packages/contract/src/limits.ts`:** export `MAX_LAST_OUTPUT_LENGTH = 4_000`.
- **`packages/contract/src/workspace.ts`:** add `lastOutput: TextSchema.trim().min(1).max(MAX_LAST_OUTPUT_LENGTH).optional()` to `WorkspaceReportSchema` (non-nullable: omitting `lastOutput` on heartbeats preserves the stored value, and blank/NUL values are rejected). (`WorkspaceSchema` and `GET /v1/workspaces` stay unchanged so `sofa ls` and the CLI offline cache stay compact.)
- **`packages/contract/src/project.ts`:** `deskToolsUrl: OptionalToolsUrlSchema` in `ProjectConfigSchema`, and `z.string().nullable().default(null)` in `ProjectSchema`, so that a new CLI still reads an older API.
- **`packages/contract/src/workspace-tools.ts`** (re-exported from `index.ts`): the tools of section 4, each with a name, a description and one of these inputs, which `apps/api` checks on each call. None takes a project or a kind.

```ts
export const WORKSPACE_TOOLS = {
  workspaceStart: {
    name: 'workspace_start',
    description: 'Start a new task in this project, …',
    input: z.strictObject({prompt: LongTextSchema, name: WorkspaceNameSchema.optional()}),
  },
  // …and the 9 others of section 4
} as const satisfies Record<string, ToolDefinition>;
```

### 3. Control Plane Private API, Sizing & Manifests (`apps/api`)

**Private listener (`:8081`, in `project-routes.ts` behind `requireSupportedCli`; `404` on `:8080` and `:8082`):**

| Method & Path | Request | Success | Error codes |
| --- | --- | --- | --- |
| `POST /v1/projects/:name/desk` | No request body (matches `/wake` and `/sleep`) | `201` `Workspace` + `Location` (created), or `200` `Workspace` (existing/woken) | `404 NOT_FOUND`, `409 PROJECT_PAUSED` |

**Atomic `openDesk(database, projectName)` (`workspace-store.ts` & `workspace-manager.ts`):**
1. Validate `projectName` (`ProjectNameSchema`, invalid -> `null` -> `404`).
2. Retry loop (up to `MAX_NAME_ATTEMPTS = 10` on `error.constraint === 'Workspace_name_key'` with `UNIQUE_VIOLATION` `23505`, matching `createWorkspace()`). On `error.constraint?.startsWith('Workspace_one_open_desk_per_project_')`, `openDesk()` itself runs the loop once more, which finds the other desk:
   - Start a transaction locking the `Project` row with `.forNoKeyUpdate()` (`null` -> return `null`), serializing concurrent desk creation for this project without blocking unrelated foreign-key checks.
   - Query and lock the existing open desk in one step: `WHERE projectId = project.id AND kind = 'desk' AND state <> 'archived'` with `.forUpdate()`.
   - **If found** (explicit handling of every non-`archived` `WorkspaceState`):
     - `running | starting | queued | failed | proposed`: return `{ workspace, created: false }` unchanged (a `running` desk still opens when paused; a `failed` desk is returned with its `failureReason` so the CLI tells Nathan to run `sofa retry` or `sofa rm` instead of silently hiding crash reasons).
     - `asleep | sleeping`: run `wakeLocked(tx, locked)` on the already-locked desk row (enforcing `Project.paused` -> `409`), returning `{ workspace, created: false }`.
   - **If not found:**
     - Enforce `findPause(project)` (`409 PROJECT_PAUSED`).
     - Derive desk name: `deriveDeskName(project.name, attempt)` — base `<slug(project.name, max 25)>-desk` on attempt 1 (e.g., `watch-club-desk`, `life-desk`), or `<slug(project.name, max 20)>-desk-<4hex>` on subsequent attempts (always valid `WorkspaceNameSchema`, `<= 30` chars).
     - Insert `Workspace` (`kind: 'desk'`, `state: 'queued'`, `prompt: null`, `previewToken: randomBytes(16).toString('hex')`, `lastActiveAt: now()`).
     - Insert `WorkspaceBranch` rows for every `project.repos[]` with **`branch: repo.defaultBranch`** (preserving `direct` commit workflow for life projects and `branches` `pre-push` guardrail for code projects).
     - Return `{ workspace, created: true }`.
3. Post-commit in `WorkspaceManager.openDesk()`: call `continueWaking(workspace.state)` (triggers `requestSchedule()` when `queued` or `onSleepActivity()` when `sleeping`).

**Scoped reads, mutations & open-task cap (`workspace-store.ts`, `workspace-manager.ts`):**
- A refusal is a `WorkspaceRefusalError`, and a missing workspace `null`. The private routes turn them into `409` and `404`, and the tools into tool errors with the same code. `WorkspaceRefusalCode` gets `CANNOT_MESSAGE_SELF` and `DESK_TASK_LIMIT_REACHED`.
- `AuthenticatedWorkspace` gets `projectId`. `WorkspaceManager.create()`, `wake()` and `sendMessage()` take and pass on the options below.
- `listProjectWorkspaces(projectId, {includeArchived, limit})` returns `{workspaces, total}`, latest first. `findProjectWorkspaceDetail(projectId, idOrName)` returns the workspace, `lastOutput`, its 20 latest messages, oldest first, and how many it has, or `null`.
- Thread optional `{ projectId?: string }` into `changeWorkspace()` (filtering `projectId` in the SQL `WHERE` clause *before* `.forUpdate()`, so cross-project targets are never locked and immediately return `null`).
- Thread optional `{ projectId?: string; senderWorkspaceId?: string }` into `createMessage()` and `{ projectId?: string }` into `wakeWorkspace()`:
  - In `createMessage()`: reject `locked.id === senderWorkspaceId` with `CANNOT_MESSAGE_SELF`, and reject `locked.kind === 'job' || locked.kind === 'triage'` or `!canRun(locked.state)` with `WORKSPACE_NOT_MESSAGEABLE` **before** checking `Project.paused`.
  - In `wakeWorkspace()`: reject `locked.kind === 'job' || locked.kind === 'triage'` or `!canRun(locked.state)` with `WORKSPACE_NOT_WAKEABLE` **before** checking pauses.
- In `createWorkspace()`: accept optional `{ projectId?: string; maxOpenTasks?: number }`, both set by `workspace_start`. With either, lock the `Project` row by ID and name with `.forNoKeyUpdate()` inside the insert transaction, and return `null` if there is none. With `maxOpenTasks` (10), count `WHERE projectId = project.id AND kind = 'task' AND state <> 'archived'`; if `>= maxOpenTasks`, throw `WorkspaceRefusalError('DESK_TASK_LIMIT_REACHED', ...)`.

**Desk sizing, slots, previews & pod manifests (`workspace-store.ts`, `workspace-manifests.ts`):**
- `projectOfKind(project, kind)` in `workspace-manifests.ts` returns the project as it is, or for a desk with `DESK_RESOURCES` and without what a desk does not run. `buildPvc()` and `buildPod()` both start from it.
  - Used in `toWorkspace()`, `fillSlots()`, and enforced defensively inside both `buildPvc()` (`5Gi`) and `buildPod()` (`1Gi` memory limit, `100m` CPU / `128Mi` memory request).
  - In `fillSlots()`: `kind === 'desk'` neither needs a slot of nor counts against `project.maxWorkspaces` (both when tallying active pods and when checking slots for queued workspaces—at most 1 open desk per project exists, and a project with `maxWorkspaces: 1` must still be able to run a task alongside its running desk). `Project.paused` still gates desk scheduling identically to all other workspaces.
- `previewsOf()` (`workspace-store.ts`) decides the previews of a workspace. Select `kind` alongside `id`, `name`, `state`, `version`, `previewToken`, and return `previews: row.kind === 'desk' ? [] : (project?.previews ?? [])` in both `findWorkspacePreviews()` and `findWorkspaceByPreviewToken()` so BOTH `GET /v1/workspaces/:idOrName/urls` and `public-server.ts` enforce zero desk previews from a single place.
- In `findStartingWorkspace()` **and** defensively inside `buildPod()`: desks always use `effectivePreparedRunId = null` (never clones a multi-GB prepared copy into a `5Gi` desk PVC).
- In `buildPod()`:
  - Add `SOFA_WORKSPACE_KIND: workspace.kind` to `workspace` container env (for all workspace kinds) and `'sofa.k-labs.io/kind': workspace.kind` to pod/PVC metadata labels.
  - When `workspace.kind === 'desk'`:
    - Always use `DESK_RESOURCES` and `preparedRunId = null`.
    - Pass empty `services` to `buildInitContainer` (creates only `/workspace/home` and `/workspace/repos`) and `buildServiceContainers` (0 service containers), and omit `SOFA_PREVIEW_URL_*`.
    - In `buildBootConfig()`: always set `devCommand: null`. Keep `project.setupCommand` only if `fitsResources(project.resources, DESK_RESOURCES)`: the memory limit and the disk of the project are at most those of a desk. So life projects can initialize notes/tools at their desk, and desks of code projects start without a heavy build or database.
  - Keeps `project.secretName` (`envFrom`), `SOFA_CHEZMOI_REPO`, `SOFA_GATEWAY_SSH_PUBLIC_KEY`, SSH port `2222`, `restartPolicy: 'Always'`, `terminationGracePeriodSeconds: 30`, `hostUsers: false`, and `restricted` PSS.
- In `apps/api/src/github.ts`: no changes needed (`kind === 'desk'` already receives `write` for `branches`/`direct` repos and `read` for `read` repos, with `klabs` unconditionally denied; `boot.ts` already installs the `pre-push` guardrail on `branches` repos and leaves `direct` repos free to push to `defaultBranch`).

### 4. Workspace Tools (`apps/api/src/workspace-tools.ts`)

**A tool has two halves**, as in [INF-79](2026-12-26-inf-79-phones-from-a-mac.md). Metorial holds its definition, in the custom provider `sofa-workspaces`, so a project's endpoint and its filters decide which agents get it. The Outpost in `sofa-api` answers its calls, so they never reach Metorial.

- **The Outpost only answers a tool that Metorial listed for that connection**, under the name it was listed with, as Metorial can add a prefix. It keeps that list for a minute, and gets it first if a call comes without one. Any other call goes to Metorial. `INF-72` and `INF-79` share this: whichever comes first builds it.
- **The provider in Metorial** is a hosted function that lists the tools, and answers a call with an error that says to connect through Sofa. `METORIAL_API_KEY=… pnpm --filter @sofa/metorial publish-tools` publishes a new version after a change of a definition.
- **Which agents:** those whose endpoint has the provider: `triage` uses `readToolsUrl`; a `desk` uses `deskToolsUrl`, else `writeToolsUrl`, else `readToolsUrl`; the other kinds use `writeToolsUrl`, else `readToolsUrl`. No endpoint, no tools from Metorial. `INF-70`'s setup of a pod uses the same rule, so that a project with only `deskToolsUrl` still gives its desk tools. The tokens of the endpoints are in `Secret/sofa-metorial` (namespace `sofa`), which only `sofa-api` gets, and never in `project.secretName`.

```mermaid
sequenceDiagram
  participant PI as Pi in a desk
  participant OUT as sofa-api (Outpost)
  participant PG as Postgres 18
  PI->>OUT: workspace_start { prompt }
  OUT->>PG: the workspace of this token (starting or running)
  OUT->>PG: create a task in the same project, if fewer than 10 are open
  OUT->>OUT: log { workspaceId, kind, projectId, tool, targetWorkspaceId, outcome }
  OUT-->>PI: its name, state and branches
```

| Tool | Input | Does |
| --- | --- | --- |
| `workspace_list` | `{ includeArchived?, limit? }` (`1..100`, default `50`) | The project's workspaces, latest first: name, kind, state, what Pi is doing, branches, what it waits for, why it failed. Says "N of total" when there are more |
| `workspace_read` | `{ workspace }` | One workspace: the above, its opening prompt, `lastOutput`, and its 20 latest messages, marked as delivered or not |
| `workspace_start` | `{ prompt, name? }` | A `task` on its own branch (`sofa/<name>`). Calls `WorkspaceManager.create()` with the caller's `projectId` and `maxOpenTasks: 10` |
| `workspace_message` | `{ workspace, text }` | Stores a message for the workspace's first Pi tab, and wakes it if needed |
| `workspace_wake` | `{ workspace }` | Wakes it without a message |

- **Only the caller's project**, in the SQL and before any lock. A workspace of another project is "not found", as one that doesn't exist.
- **Refusals** are tool errors with a code and a reason: `VALIDATION_ERROR`, `PROJECT_PAUSED`, `DESK_TASK_LIMIT_REACHED`, `NOT_FOUND`, `WORKSPACE_ALREADY_EXISTS`, `CANNOT_MESSAGE_SELF`, `WORKSPACE_NOT_MESSAGEABLE`, `WORKSPACE_NOT_WAKEABLE`. The last three come before the check for pauses.
- **Answers are bounded text:** `1_000` characters per prompt or message, `16_000` in all, with a mark where text was cut.
- **Logs** have the IDs, the tool and the outcome, and never a prompt, a message, `lastOutput` or a token.
- **No tool** deletes a workspace, changes a project or its settings, or pauses anything.

**Schedules**, over the `ScheduleManager` that `INF-73` built, with the caller's `projectId`, in the same provider:

| Tool | Input | Does |
| --- | --- | --- |
| `schedule_list` | | The project's schedules, with their last and next run |
| `schedule_create` | `CreateScheduleRequestSchema` without its project | |
| `schedule_update` | `{ schedule, ...UpdateScheduleRequestSchema }` | |
| `schedule_control` | `{ schedule, action: pause, resume or run }` | |
| `schedule_delete` | `{ schedule }` | |

`schedule` is a name or an ID. They answer with the refusals of `ScheduleManager`, as tool errors.

### 5. Pod Runtime & Desk Prompt (`packages/pod`)

**1. One-shot `output` message & `lastOutput` capture (`pi-bridge.ts`, `protocol.ts`, `agent-connection.ts`, `agent.ts`, `workspace-store.ts`):**
- Add a dedicated one-shot message `{ type: 'output', text: string, primary?: boolean }`, separate from the persistent `TabState`, so that a reconnected socket never replays old output: its type in `AgentMessage` (`protocol.ts`), its schema in `AgentMessageSchema` (`agent.ts`, the only one of the three with Zod), and `AgentConnection.sendOutput(text, isPrimary)` (`agent-connection.ts`).
- In `pi-bridge.ts`:
  - Reset `lastAssistantText = undefined` on `before_agent_start` (and on `session_start`/`session_shutdown`).
  - On `message_end` (`event.message.role === 'assistant'`), extract concatenated text blocks from `event.message.content`, strip `\0`, trim, and cap with `.slice(0, MAX_LAST_OUTPUT_LENGTH).replace(/[\uD800-\uDBFF]$/, '').trimEnd()`.
  - On `agent_settled`: if `!event.aborted && lastAssistantText`, emit one-shot `connection?.sendOutput(lastAssistantText, isPrimary)` and clear `lastAssistantText` (not sent on aborted turns or intermediate tool-calling turns).
- In `agent.ts`:
  - On receiving `{ type: 'output', text, primary }`: accept when `primary === true` OR when no connected tab in `this.tabs` has `primary === true`. Store `this.unreportedOutput = text`, and call `this.wait.abort()` immediately so `reportForever` sends the update right away (after `debounceMs`, never waiting 60 s for the next heartbeat).
  - Include `lastOutput` in `POST /internal/report` ONLY while `unreportedOutput` is set. Forget it after `sendReport` succeeds, unless a newer one replaced it meanwhile, so subsequent 60 s heartbeats omit `lastOutput`. Also forget it when the API answers `400`, as an API older than the pod does: the states must still arrive.
- In `recordReport()` (`workspace-store.ts`): update `Workspace.lastOutput` only when `report.lastOutput !== undefined`.
- Non-interactive `job`/`triage` pods (`pi --print`) do not run `pi-bridge` in TUI mode and leave `Workspace.lastOutput` as `null`.

**2. The desk's prompt (`pi-bridge.ts`):** in `before_agent_start`, for `SOFA_WORKSPACE_KIND=desk` and Pi's own session rather than a subagent's, `sections.sofa_desk` says that this workspace is the desk of `SOFA_PROJECT_NAME`, on its default branches, for questions, planning and following work in other workspaces. It doesn't name tools, which describe themselves and may not be there.

### 6. CLI & `Alt+s` Picker (`apps/cli`)

| Command | Behavior |
| --- | --- |
| `sofa desk <project> [--ssh] [--no-attach] [--json]` | Rejects `--ssh` whenever `--no-attach` or `--json` is set. Calls `POST /v1/projects/${encodeURIComponent(project)}/desk` with no body (with `.`/`..` guard), upserts the workspace into `workspacesCache`. With `--json`, prints JSON and exits. With `--no-attach`, prints a neutral summary (`Desk <name>`, `State`, `Project`, `Branch`es — not `Created workspace`, since the desk may have existed or woken) and exits. Otherwise calls `attachWorkspace({ workspace, useSsh }, terminal)`, which checks `unattachableReason(workspace)` before it enters a local session (failing with `failureReason` and how to go on if `failed`), and does not fetch the workspace again. |

- **`Alt+s` picker (`agent-tmux`):** Zero changes required. Because `sofa ls --tsv` already includes desks (`kind: 'desk'`, name `<project>-desk`), desks appear in `Alt+s` by urgency, deduplicate `☁ <project>-desk` wrappers, attach on `Enter`, and sleep on `Ctrl+d`.

## Failure Modes & Security Invariants

| Scenario | Enforced Behavior |
| --- | --- |
| An agent calls a workspace tool that its endpoint doesn't have | The Outpost didn't get it in Metorial's list, so it forwards the call, and Metorial refuses it. |
| An agent names another project's workspace | SQL filters by `projectId` before `FOR UPDATE`: `NOT_FOUND`, as for one that doesn't exist, and no lock on it. |
| An agent passes `{ project: "other", prompt: "..." }` to `workspace_start` | The strict input refuses the unknown field. The project is always the caller's. |
| Prompt-injected or looping desk spawns unbounded task pods | `workspace_start` caps open (`state <> 'archived'`) tasks at `10` per project (`DESK_TASK_LIMIT_REACHED`), enforced transactionally under `Project FOR NO KEY UPDATE`. |
| Desk tries to delete a workspace, edit project YAML, change settings, or reach `:8081` | No tool does it; `CiliumNetworkPolicy/sofa-workspaces` blocks `:8081`. |
| Desk tries to message itself | `workspace_message` answers `CANNOT_MESSAGE_SELF`, before pause checks. |
| Desk tries to message or wake a `job` or `triage` workspace | `WORKSPACE_NOT_MESSAGEABLE` or `WORKSPACE_NOT_WAKEABLE`, before pause checks. `workspace_list` and `workspace_read` still work (`lastOutput: null` for `pi --print` pods). |
| The project is paused (`INF-78`) | `sofa desk` still attaches to an already-`running` desk, but creating/waking a desk, `workspace_start`, `workspace_wake`, and `workspace_message` to an `asleep`/`sleeping` target answer `PROJECT_PAUSED`. |
| Two concurrent `sofa desk <project>` calls when no desk exists | `Project FOR NO KEY UPDATE` + `Workspace_one_open_desk_per_project` partial unique index guarantee one desk row; both callers receive the same desk (`201` + `200`). |
| Desk archived (`sofa rm`), then `sofa desk <project>` called again | Partial unique index allows the new desk; name collision with archived `<project>-desk` automatically suffixes `-<4hex>`. |
| Desk token revoked mid-tool-call (sleep, crash, or `rm`) | The Outpost refuses the token with `401`, and Pi gets a tool error. |
| Desk pod pushes on `access: 'branches'` vs `access: 'direct'` | `branches`: `boot.ts` installs `pre-push` hook blocking `defaultBranch` (GitHub branch protection enforces server-side). `direct`: commits/pushes to `defaultBranch` allowed (life project notes). `read`: read-only GitHub token. |
| Preview request hits a desk's `previewToken` or `/urls` | `previewsOf()` returns `[]` for `kind === 'desk'`, blocking both `/urls` and `public-server.ts` from one place. |

## Key Decisions & Assumed Defaults

**Decisions:**
- **MCP tools defined in Metorial, not tools built into Pi** (changed on 2026-12-26): all agents get their tools in one way, and a project's Metorial configuration decides who gets which. The Outpost answers them, so prompts and answers stay in the cluster. The cost is waiting for `INF-70`.
- **An endpoint of its own for desks (`deskToolsUrl`)**: tasks and desks would otherwise share `writeToolsUrl`, and Metorial couldn't give the tools to desks only. It's optional: a life project's desk can use the same endpoint as its other workspaces.
- **No request body on `POST /v1/projects/:name/desk`:** Matches `/wake` and `/sleep` cleanly without a one-off `OpenDeskRequestSchema`.
- **The same small resources for every desk:** `1Gi` RAM, `5Gi` PVC, 0 services, 0 previews, `devCommand: null`, `preparedRunId: null`, and exempt from `project.maxWorkspaces`. A desk whose project needs more memory or disk than that also has no `setupCommand`, so code/app desks stay fast (~3 s boot) planning pods. The others keep it, so life projects can initialize notes/tools at their desk.
- **Desk spawn safety cap (`10` open tasks per project):** Caps `workspace_start` at `10` open (`state <> 'archived'`) tasks per project (`DESK_TASK_LIMIT_REACHED`) so a prompt-injected or looping desk can never spawn unbounded task pods even on projects with `maxWorkspaces: null`.
- **Inspecting workspaces via DB `lastOutput` (one-shot `output` message <= `4_000` chars on non-aborted `agent_settled`) + recent `messages` instead of Kubernetes `pods/log`:** Interactive `task` pods run Pi inside tmux (so `pods/log` doesn't contain Pi's chat anyway), works for `asleep` and 0-repo workspaces, and requires zero new Kubernetes RBAC (`pods/log`). Non-interactive `job`/`triage` pods (`pi --print`) leave `lastOutput: null`.
- **Desk-created/woken work respects `Project.paused`, and desk messages use `source: 'user'`:** Matches `INF-78` (a pause stops all new work of a project) while keeping human-directed desk messages separate from unattended webhook wake loops (`autoWakesInARow`).
- **`sofa desk <project>` does not auto-retry a `failed` desk:** Surfaces `failureReason` clearly so Nathan chooses `sofa retry` (preserving PVC) or `sofa rm` (fresh desk).
- **Metorial decides, not the kind of workspace:** if a task's endpoint has these tools, it can use them within its project. The cap on open tasks holds for all.

**Assumed defaults:**
- **Desk name format:** `<project-slug>-desk` (falling back to `<project-slug>-desk-<4hex>` if taken by an archived workspace).
- **`lastOutput` cap:** `4_000` chars; `workspace_list` returns `50` by default (max `100`); recent messages in `workspace_read`: latest `20` (oldest-first) and their total; answers' text caps: `1_000` chars per prompt/message excerpt, `16_000` chars total output.

## Acceptance Criteria (Test Gate)

**Automated checks & Vitest + Postgres 18 tests (`nat-e/sofa`, `pnpm check`, `pnpm test`, `pnpm build`):**
- [ ] **Migration & schema:** `prisma db migrate --no-advance-ref` and `prisma db verify` pass on Postgres 18 using wire naming (`name: "Workspace_one_open_desk_per_project"`); SQL test confirms the partial unique index rejects a second open `kind = 'desk'` row for the same `projectId`, permits multiple `task`/`job` rows, and permits a new `desk` after the prior one is `archived`.
- [ ] **Private `POST /v1/projects/:name/desk` & lifecycle (Postgres 18 + fake `WorkspaceCluster`):**
  - Creates a `desk` (`201`, no request body) with `branch = repo.defaultBranch` on every repo and `<project>-desk` naming; concurrent calls return the single desk (`201` + `200`).
  - Re-calling returns `200` on `running`/`queued`/`starting`/`failed`/`proposed` (preserving `running` even while paused; not auto-retrying `failed`), wakes `asleep`/`sleeping` (`200`, or `409` when paused), and after `DELETE` creates a fresh desk with `-<4hex>` fallback on name collision.
  - `fillSlots()` starts a `desk` even when `project.maxWorkspaces` is reached, **and** a running `desk` does NOT consume `project.maxWorkspaces` for a queued `task` (e.g., `maxWorkspaces: 1` with a running `desk` still promotes a queued `task` to `starting`).
  - `previewsOf()` returns `[]` for `kind === 'desk'` in both `findWorkspacePreviews()` (`/urls`) and `findWorkspaceByPreviewToken()` (`public-server.ts`).
  - `findStartingWorkspace()` returns `preparedRunId: null`; `buildPvc()` and `buildPod()` defensively enforce `DESK_RESOURCES` and `preparedRunId = null`, set `SOFA_WORKSPACE_KIND` and `sofa.k-labs.io/kind`, omit services/`devCommand`/preview URLs, and keep `setupCommand` only for projects that fit in a desk.
- [ ] **Workspace tools (Postgres 18, with a fake Metorial that lists tools):**
  - The Outpost answers a listed tool itself, also with a prefix in its name, and on the first call after `sofa-api` restarts. The fake Metorial never sees these calls. It does get a call to a tool it didn't list.
  - A revoked token, or one of a `sleeping` workspace, gets `401`.
  - From Watch Club's desk, `workspace_list` shows nothing of another project and respects `limit`. `workspace_read`, `workspace_message` and `workspace_wake` answer `NOT_FOUND` for another project's workspace, without locking its row. `workspace_start` refuses a `project` field and always creates a `task` in Watch Club.
  - An 11th open task is refused, also when `project.maxWorkspaces` is `null`, and archiving one allows another.
  - Messaging itself, and messaging or waking a `job` or `triage`, are refused before pauses are checked. Messaging an `asleep` task wakes it, or is refused when paused. `workspace_read` returns `lastOutput`, kept across heartbeats and sleep, and up to 20 messages in order.
  - Logs have IDs, tool and outcome, and never prompts, messages, `lastOutput` or tokens.
- [ ] **`deskToolsUrl`:** it's kept through the migration, `POST`, `PUT` and `GET /v1/projects`, and `sofa project edit` and `export`. An older CLI is told to update. Each kind of workspace gets the endpoint of section 4, for every combination of the three URLs.
- [ ] **Schedule tools:** a desk creates, changes, pauses, runs and deletes a schedule of its project, and can't see one of another. A wrong cron or a name in use is a clear refusal.
- [ ] **Pod runtime & CLI (`packages/pod`, `apps/cli`):**
  - `sofa-agent` handles one-shot `output` messages (preferring primary tab, falling back only when no primary tab is connected, aborting `this.wait` immediately for prompt reporting) without mutating `this.tabs`.
  - `pi-bridge` resets buffered text on `before_agent_start`, emits one-shot `{ type: 'output', text, primary? }` on non-aborted `agent_settled` (surrogate-safely capped at `4_000` chars, NUL-stripped), and adds `sections.sofa_desk` only for `SOFA_WORKSPACE_KIND=desk`, never in a subagent or outside Sofa.
  - `sofa desk <project>` tests cover create+attach, existing+attach, `--ssh`, `--no-attach` (neutral `Desk <name>` formatting), `--json`, rejecting `--ssh` with `--no-attach` or `--json`, `failed` desk refusal with `failureReason`, cache upsert, and `.`/`..` guard.

**Live end-to-end verification on `klabs-kflix-2770800`:**
- [ ] **Metorial:** adding `sofa-workspaces` to a project's desk endpoint gives its desk the tools, without a change in Sofa, and filtering one out takes it away. Metorial's trace of the session shows none of their calls.
- [ ] **Live project desk & follow-up E2E:** run `sofa desk watch_club` -> attaches to `watch-club-desk` (`1Gi` pod, 0 services, on `main`, `pre-push` hook protecting `main`); ask Pi to start a task -> `workspace_start` creates a `task` workspace on `sofa/<name>`; wait for it to finish and sleep -> ask desk how it went (`workspace_read` shows `lastOutput` and status) and ask desk to send a follow-up (`workspace_message` wakes the sleeping task and delivers the message to its first Pi tab).
- [ ] **Cross-project check:** from inside `watch-club-desk`, the tools can't see or touch a second project's workspaces, and a `task` whose endpoint lacks them has none.

**High-risk areas (human diff check required):** which calls the Outpost answers or forwards, SQL `projectId` scoping in `apps/api/src/workspace-tools.ts` and `workspace-store.ts`, wire-named partial unique index migration SQL, `openDesk()` and `maxOpenTasks` concurrency/locking, and logs never having prompts, message text, or `lastOutput`.
