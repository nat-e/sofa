# Put idle workspaces to sleep and wake them

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-65](https://linear.app/kotor/issue/INF-65/put-idle-workspaces-to-sleep-and-wake-them)

## Goal & Outcome

Workspaces that have had no keypresses for 30 minutes and have every Pi tab `idle` or `done` automatically stop their pod to free memory and slots while keeping their volume intact. Waking a workspace—manually with `sofa wake`, automatically on `sofa attach`, or when a message arrives—restarts its pod on the same volume with all files, uncommitted changes, Pi chat history, and service data preserved. Any wake or message that arrives while a workspace is still shutting down (`sleeping`) is stored and acted on as soon as the pod stops, so nothing is lost.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Prisma 8 schema & migration (`apps/api`):** add `Workspace.wakeRequested` (`Boolean @default(false)`) and the `Message` table (`id`, `workspaceId`, `text`, `deliveredAt`, `createdAt`) so messages sent while `sleeping` or `asleep` are durably stored and delivered after wake.
  - **Shared contract (`packages/contract`):** additive Zod 4 schemas for workspace messages (`CreateWorkspaceMessageRequestSchema`, `WorkspaceMessageSchema`, `WorkspaceMessageListResponseSchema`). `MIN_CLI_VERSION` stays `"0.2.0"` (and `POST /internal/report` stays unchanged `{ ok: true }`).
  - **Control plane (`apps/api`):**
    - Private `:8081` endpoints: `POST /v1/workspaces/:idOrName/sleep`, `POST /v1/workspaces/:idOrName/wake`, and `POST /v1/workspaces/:idOrName/messages`.
    - Internal `:8082` endpoints: `GET /internal/messages` and `POST /internal/messages/:messageId/ack`, plus tightening `authenticateWorkspace` to `state IN ('starting', 'running')`.
    - Reconciler (`apps/api/src/reconciler.ts`, built on INF-63): 30-minute idle sleep check via atomic `FOR UPDATE` `sleepIfIdle()`, `sleeping -> asleep | queued` completion (with a 3 s fast-poll cadence while any workspace is `sleeping`), and retry of missed graceful `deletePod` calls.
    - Explicit `terminationGracePeriodSeconds: 30` on workspace Pods (`apps/api/src/workspace-manifests.ts`) for clean Postgres/service shutdown.
  - **Pod runtime (`packages/pod`):**
    - Keypress-only idle tracking in `sofa-agent` polled every 10 s via `tmux list-sessions -F '#{session_activity}'` (`timeout: 2_000`) plus multi-tab active detection (`any tab working | background`), ignoring background pane output, `dev` logs, `SIGWINCH`, and idle mosh connections.
    - Graceful `SIGTERM`/`SIGINT` shutdown in `packages/pod/src/bin/boot.ts` (filtering out dead panes via `#{pane_dead} #{pane_pid}`) so Pi flushes session JSONL files and `tmux`/`process-compose` stop cleanly before container exit, paired with `SOFA_PRIMARY_TAB=1` on the initial `pi` window and `pi --continue` on wake (restoring the most recent session or creating a new one if none exists).
    - Bidirectional Unix-socket message delivery (`sofa-agent` -> primary `pi-bridge` tab -> `pi.sendUserMessage(text, { deliverAs: 'followUp' })` -> ack), preserving FIFO order and at-least-once semantics.
  - **CLI (`apps/cli`):** `sofa wake <workspace> [--json]`, wiring INF-62's `sofa sleep <workspace> [--json]` against the live endpoint (retaining the Phase 1 `404` -> `GET` fallback for older servers, adding already-asleep output), and updating INF-58's `sofa attach` / `sofa _connect` auto-wake flow for `asleep` and `sleeping` workspaces.
- **Out of scope:**
  - `nat-e/klabs` manifest, RBAC, NetworkPolicy, or Terraform changes (INF-57 already grants pod delete/list RBAC and `:8082` pod-to-API connectivity; `sofa-gateway` already forwards `/v1/*`).
  - Nightly volume backups to Hetzner Object Storage (INF-69) and prepared copies (INF-66).
  - Desk MCP `workspace_message` tool (INF-72), webhook-triggered wake-ups, and the 5-event-wake limit (INF-75).
  - Packing sleeping volumes into object storage or preserving extra tmux windows / running dev processes across sleep (per `docs/spec.md`, sleeping keeps the PVC and restarts tmux with `pi` and `dev`).

## Architecture & Boundaries

```mermaid
flowchart LR
  CLI["sofa CLI\nsleep · wake · attach"] -->|"Tailscale HTTPS"| API_PRIV["apps/api (:8081)\n/sleep · /wake · /messages"]

  subgraph cp ["apps/api"]
    MGR["WorkspaceManager\nsleep · wake · sendMessage\n(onSleepActivity callback)"]
    REC["Reconciler\nidle check (30m, FOR UPDATE)\nsleeping completion (3s poll)"]
    API_INT["Internal app (:8082)\n/report · /messages · /ack"]
  end

  PG[("Postgres 18\nWorkspace + Message")]
  K8S["K8s API\nns: sofa-workspaces"]

  subgraph pod ["Pod ws-<id> (terminationGracePeriodSeconds: 30)"]
    BOOT["boot.ts (SIGTERM -> stop live panes + tmux)"]
    AGENT["sofa-agent (10s timer)\ntmux session_activity + tab state\nFIFO message poll & ack"]
    PI["pi-bridge (first tab)\npi.sendUserMessage(followUp)"]
    SVC["service containers\n(Postgres SIGINT fast shutdown / STOPSIGNAL)"]
    PVC[("PVC ws-<id>\nkept across sleep")]
  end

  API_PRIV --> MGR
  MGR --> PG
  MGR -->|"graceful deletePod"| K8S
  REC --> PG
  REC -->|"listPods / deletePod(uid)"| K8S
  K8S -.->|"SIGTERM / delete Pod only"| pod
  pod --> PVC
  AGENT -->|"POST /report · GET /messages · POST /ack"| API_INT
  API_INT --> PG
  AGENT <-->|"Unix sock /tmp/sofa-agent.sock"| PI
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `packages/contract` | Additive message Zod 4 schemas | Break existing `WorkspaceSchema`, `POST /internal/report`, or `MIN_CLI_VERSION` |
| `apps/api/src/workspace-store.ts` | Atomic `FOR UPDATE` `sleepWorkspace`, `sleepIfIdle`, `wakeWorkspace`, `completeSleepingWorkspace`, `createMessage`, `listPendingMessages`, `ackMessage` | Hold DB locks across K8s HTTP calls; delete PVCs on sleep |
| `apps/api/src/workspace-manager.ts` & `reconciler.ts` | Initiating graceful `deletePod`, 30-minute idle detection, fast 3 s `sleeping` completion loop (`fastPollRequested` flag), decoupled via `onSleepActivity`/`onSlotFreed` callbacks from `main.ts` | Force-delete (`gracePeriodSeconds: 0`) healthy pods during sleep; treat `sleeping` pod termination as `failed`; create circular dependencies between manager and reconciler |
| `apps/api/src/internal-app.ts` | Authenticating `starting \| running` pods, serving `/internal/messages` and `/ack` (verifying active token inside `ackMessage`) | Accept revoked tokens from `sleeping` or `asleep` pods |
| `packages/pod` (`boot`, `agent`, `pi-bridge`) | 10 s keypress-only tmux polling, multi-tab active check, graceful `SIGTERM` live-pane teardown, primary-tab FIFO `pi.sendUserMessage` delivery & ack | Track `window_activity`; signal dead panes (`pane_dead != 0`); enable `expandPromptTemplates` on delivered messages |
| `apps/cli` | `sofa wake`, live `sofa sleep`, cache upsert, and `sofa attach` single-wake `_connect` loop | Talk to Kubernetes directly |

**Dependency direction:** `apps/api`, `apps/cli`, and `packages/pod` depend only on `packages/contract`. Inside pods, only `sofa-agent` calls `:8082`; `pi-bridge` communicates solely over `/tmp/sofa-agent.sock`.

## Data Model & Interfaces

### 1. Prisma 8 Schema & Lifecycle (`apps/api/src/prisma/contract.prisma`)

```mermaid
erDiagram
  Workspace ||--o{ Message : receives

  Workspace {
    uuid id PK
    WorkspaceState state
    AgentState agentState
    boolean wakeRequested "new, default false"
    datetime lastActiveAt
    int version
    string tokenHash "nullable"
    string sshHostPublicKey "nullable"
  }
  Message {
    uuid id PK
    uuid workspaceId FK
    string text
    datetime deliveredAt "nullable"
    datetime createdAt
  }
```

```mermaid
stateDiagram-v2
  running --> sleeping: manual /sleep or idle >= 30m (FOR UPDATE)\n(clear tokenHash/sshHostPublicKey/agentState/waitingFor, graceful deletePod)
  sleeping --> sleeping: /wake or /messages\n(wakeRequested = true [no-op if already true], store Message)
  sleeping --> asleep: pod gone & !wakeRequested\n(slot freed, schedule next)
  sleeping --> queued: pod gone & wakeRequested & !paused\n(wakeRequested = false, lastActiveAt = now, schedule)
  asleep --> queued: /wake or /messages & !paused\n(lastActiveAt = now, schedule)
  queued --> starting: slot free (reuse PVC ws-<id>)
  starting --> running: ready=true (pi --continue, deliver pending Messages)
```

Migration `add_sleep_wake_and_messages` adds `wakeRequested Boolean @default(false)` to `Workspace` and creates `Message`:

```prisma
// Added to model Workspace:
/// Whether a wake or message arrived while `sleeping`, so the workspace re-queues once its pod stops.
wakeRequested Boolean   @default(false)
messages      Message[]

/// A message waiting for, or delivered to, a workspace's first Pi tab.
model Message {
  id          Uuid               @id @onCreate(uuid(7))
  workspaceId Uuid
  workspace   Workspace          @relation(fields: [workspaceId], references: [id], onDelete: Cascade)
  text        String
  deliveredAt DateTime?
  createdAt   temporal.CreatedAt

  @@index([workspaceId, deliveredAt, createdAt])
}
```

- `wakeRequested` is reset to `false` in `sleepWorkspace`, `sleepIfIdle`, `completeSleepingWorkspace`, `wakeWorkspace`, `archiveWorkspace`, and INF-63's `markWorkspaceFailed`.
- Slot accounting (`ACTIVE_STATES = ['starting', 'running', 'sleeping']`) stays unchanged: `sleeping` holds its slot until the pod has fully exited Kubernetes.

### 2. Shared Contract (`packages/contract/src/workspace.ts`)

Strictly additive (no change to `WorkspaceSchema`, `WorkspaceReportSchema`, `POST /internal/report`, or `MIN_CLI_VERSION`):

```ts
export const CreateWorkspaceMessageRequestSchema = z.strictObject({
  text: z.string().trim().min(1).max(32_768).refine(s => !s.includes('\0'), 'Must not contain NUL bytes'),
});
export type CreateWorkspaceMessageRequest = z.infer<typeof CreateWorkspaceMessageRequestSchema>;

export const WorkspaceMessageSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  text: z.string(),
  deliveredAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type WorkspaceMessage = z.infer<typeof WorkspaceMessageSchema>;

export const WorkspaceMessageListResponseSchema = z.object({
  messages: z.array(WorkspaceMessageSchema),
});
export type WorkspaceMessageListResponse = z.infer<typeof WorkspaceMessageListResponseSchema>;
```

### 3. Control Plane API & Reconciler (`apps/api`)

**Private listener (`:8081`, under `/v1/workspaces`, behind CLI version gate):**
`ApiErrorCode` adds `'WORKSPACE_NOT_SLEEPABLE'`, `'WORKSPACE_NOT_WAKEABLE'`, and `'WORKSPACE_NOT_MESSAGEABLE'`.

| Method & Path | Request | Success | Error codes |
| --- | --- | --- | --- |
| `POST /v1/workspaces/:idOrName/sleep` | — | `200` `Workspace` | `404 NOT_FOUND`, `409 WORKSPACE_NOT_SLEEPABLE` |
| `POST /v1/workspaces/:idOrName/wake` | — | `200` `Workspace` | `404 NOT_FOUND`, `409 SOFA_PAUSED \| PROJECT_PAUSED \| WORKSPACE_NOT_WAKEABLE` |
| `POST /v1/workspaces/:idOrName/messages` | `CreateWorkspaceMessageRequest` | `201` `WorkspaceMessage` | `400 VALIDATION_ERROR`, `404 NOT_FOUND`, `409 SOFA_PAUSED \| PROJECT_PAUSED \| WORKSPACE_NOT_MESSAGEABLE` |

- **`POST /sleep` (`WorkspaceManager.sleep`):** Runs inside a `FOR UPDATE` transaction on `Workspace`:
  - If already `sleeping` or `asleep`: return `200` `Workspace` idempotently (even under concurrent `/sleep` or idle-sleep races).
  - If `state !== 'running'`: return `409 WORKSPACE_NOT_SLEEPABLE`.
  - Update `state = 'sleeping'`, `wakeRequested = false`, `agentState = 'idle'`, `waitingFor = null`, `tokenHash = null`, `sshHostPublicKey = null`, `version = version + 1`.
  - After commit: call graceful `cluster.deletePod(id, { timeoutMs: 2_000 })` (never `force: true`, never delete PVC) and invoke `onSleepActivity()` so the reconciler polls in ~3 s.
- **`POST /wake` (`WorkspaceManager.wake`):** Runs inside a `FOR UPDATE` transaction on `Workspace`:
  - `queued | starting | running`: return `200` `Workspace` idempotently.
  - `failed | archived | proposed`: return `409 WORKSPACE_NOT_WAKEABLE`.
  - `asleep`: check `!settings.paused` (`409 SOFA_PAUSED`) and `!project.paused` (`409 PROJECT_PAUSED`); update `state = 'queued'`, `wakeRequested = false`, `lastActiveAt = now()`, `version = version + 1`; after commit send `workspace.schedule`; return `200` `Workspace`.
  - `sleeping`: check `!settings.paused` and `!project.paused`; if `wakeRequested` is `false`, update `wakeRequested = true` (do **not** touch `lastActiveAt` or bump `updatedAt` when `wakeRequested` is already `true` — prevents livelocking the reconciler's 2 s `updatedAt` recency guard!); invoke `onSleepActivity()`; return `200` `Workspace`.
- **`POST /messages` (`WorkspaceManager.sendMessage`):** Runs inside a `FOR UPDATE` transaction on `Workspace`:
  - Reject `archived | failed | proposed` with `409 WORKSPACE_NOT_MESSAGEABLE`.
  - If `asleep | sleeping`, enforce `!settings.paused` (`409 SOFA_PAUSED`) and `!project.paused` (`409 PROJECT_PAUSED`).
  - Insert `Message` (`deliveredAt: null`).
  - If `asleep`: transition `asleep -> queued`, `wakeRequested = false`, `lastActiveAt = now()`, `version = version + 1` (and send `workspace.schedule` after commit).
  - If `sleeping`: if `!wakeRequested`, set `wakeRequested = true` (no-op on `Workspace` if already `true`, never bumping `updatedAt` repeatedly) and invoke `onSleepActivity()`.
  - If `queued | starting | running`: refresh `lastActiveAt = now()` (preventing idle sleep before `sofa-agent` fetches the message).
  - Return `201` `WorkspaceMessage`.

**Internal listener (`:8082`, workspace pods only):**
- Tighten `authenticateWorkspace` to `state IN ('starting', 'running')` (alongside `tokenHash = null` on sleep).
- `POST /internal/report`: unchanged `{ ok: true }` response; `recordReport` uses `FOR NO KEY UPDATE` (serializing cleanly with `sleepIfIdle`'s `FOR UPDATE`).
- `GET /internal/messages`: returns `200 { messages }` for the authenticated workspace where `deliveredAt IS NULL`, ordered `createdAt ASC, id ASC`.
- `POST /internal/messages/:messageId/ack`: returns `404 NOT_FOUND` if `messageId` is not a valid UUID; inside one transaction verifies `Workspace` still matches `{ id, tokenHash }` in `('starting', 'running')` (`401 UNAUTHORIZED` if revoked by a concurrent `/sleep`) and runs `UPDATE "Message" SET "deliveredAt" = COALESCE("deliveredAt", now()) WHERE id = $1 AND "workspaceId" = $2` (`0` rows -> `404 NOT_FOUND`, `1` row -> `200 { ok: true }`, idempotent on retry).

**Reconciler additions (`apps/api/src/reconciler.ts`, env `SOFA_IDLE_SLEEP_MINUTES`, integer `>= 1`, default `30`; tests inject `idleSleepMs` directly):**
- **Atomic idle sleep (`sleepIfIdle(database, id, idleCutoff)`):** For each healthy `running` workspace whose snapshot looks idle, locks the `Workspace` row `FOR UPDATE`, re-checks `state === 'running'`, `agentState IN ('idle', 'done')`, `lastActiveAt <= idleCutoff`, and `NOT EXISTS` undelivered `Message`, and atomically sets `state = 'sleeping'`, `wakeRequested = false`, `agentState = 'idle'`, `waitingFor = null`, `tokenHash = null`, `sshHostPublicKey = null`, `version = version + 1`. Eliminates races with concurrent keypress reports, `working` transitions, or `POST /messages`! After commit, calls `cluster.deletePod(id, { timeoutMs: 2_000, uid: pod.uid })`.
- **`sleeping` completion:**
  - If Pod exists and `pod.deletionTimestamp == null`: call `cluster.deletePod(id, { timeoutMs: 2_000, uid: pod.uid })`.
  - If Pod exists and `pod.deletionTimestamp != null`: wait.
  - If Pod is absent **and** `workspace.updatedAt < listStartedAt - 2_000`: inside one `FOR UPDATE` transaction on `Workspace`, re-read `state === 'sleeping'`, `wakeRequested`, `settings.paused`, and `project.paused`:
    - If `wakeRequested && !settings.paused && !project.paused`: transition `sleeping -> queued` (`wakeRequested = false`, `agentState = 'idle'`, `waitingFor = null`, `lastActiveAt = now()`, `version = version + 1`).
    - Else: transition `sleeping -> asleep` (`wakeRequested = false`, `agentState = 'idle'`, `waitingFor = null`, `version = version + 1`).
    - Invoke `onSlotFreed()` (`workspace.schedule`).
- **Race-free fast poll while `sleeping`:** Store a `fastPollRequested` boolean (set by `onSleepActivity()` and consumed at the start of `reconcileOnce()`). After each pass, if `fastPollRequested` was set during the pass OR any workspace remains in `sleeping` (including recency-guarded ones), schedule the next pass in **3 s** (`SLEEP_POLL_INTERVAL_MS`); otherwise use the 30 s interval.

### 4. Pod Idle Detection, Graceful Shutdown & Message Delivery (`packages/pod`)

- **Keypress & multi-tab idle tracking (`packages/pod/src/agent.ts`):**
  - Inject optional `readActivitySec?: () => number | null` (default `execFileSync('tmux', ['list-sessions', '-F', '#{session_activity}'], { timeout: 2_000 })`, returning max epoch second or `null`).
  - Poll `readActivitySec()` on a **10 s timer** (shared with the message poll loop; never resets `lastSeenInputSec` on `null`). When `currentSec > lastSeenInputSec`, wake `reportForever()` immediately (max 1 report / 10 s while typing, 0 extra reports while idle, no 60 s blind spot at minute 29) and advance `lastSeenInputSec` only after `sendReport` succeeds.
  - Compute `hasActiveTab = [...this.tabs.values()].some(tab => tab.state === 'working' || tab.state === 'background')` separately from `mostUrgentTab()`. Send `activity: hasInput || hasActiveTab` and compare only `{ state, waitingFor, hasActiveTab }` (excluding `primary`) in `onChange()`.
  - Group `sendReport`, `listMessages`, `ackMessage`, and `getGitCredential` behind one narrow `ControlPlaneClient` interface on `AgentOptions`.
- **Graceful shutdown & wake (`packages/pod/src/boot.ts`, `bin/boot.ts`):**
  - Ensure `boot.ts` tags the initial `pi` window with `env SOFA_PRIMARY_TAB=1`, skips re-sending `prompt` on wake when `startedMarker` exists, and launches `pi --continue` on wake (verified in Pi `1.11.0`: resumes the most recent session for `cwd` or creates a new one if none exists).
  - In `bin/boot.ts`, register a one-shot `SIGTERM`/`SIGINT` handler: suppress child-exit `process.exit(1)`, query `tmux list-panes -a -F '#{pane_dead} #{pane_pid}'`, skip any pane where `pane_dead !== '0'` or `pid <= 1` or `pid === process.pid`, send `SIGTERM` to each live pane's process group (falling back to PID), wait up to 5 s for those PIDs to exit, run `tmux kill-server`, stop `sofa-agent` and `sshd`, and exit `0`.
- **Pod IPC & at-least-once FIFO message delivery (`agent-message.ts`, `agent-connection.ts`, `agent.ts`, `pi-bridge.ts`):**
  - Extend `TabStateSchema` with `primary: z.boolean().optional()`; add `{ type: 'message-ack', id: z.string(), ok: z.boolean() }` to `AgentMessageSchema`; define the type `DeliveryRequest` (`{ type: 'deliver-message', id: string, text: string }`), a `TabDirective` like INF-64's `ReloadRequest`, which `AgentConnection` checks by hand, as a Zod schema would end up in the bundle of `pi-bridge`.
  - In `AgentConnection.connect()`, replace `socket.resume()` with `readline.createInterface({ input: socket })` (keeping `socket.unref()` and writing the answer of `onMessage` as an ack that never overwrites `this.line` reconnect state).
  - `sofa-agent` runs one serialized FIFO delivery loop triggered on tab connect (`0 -> 1` or primary tab connect) and every 10 s while any tab is connected. Delivers to the connected `primary === true` tab (falling back to oldest connected tab), waits up to 5 s for `message-ack`, calls `POST /internal/messages/:id/ack` only when `ok === true`, and **aborts the current batch immediately** on `ok === false`, ack timeout, or HTTP `/ack` failure (retrying from the head on the next pass so `msg[i+1]` never jumps ahead of `msg[i]`).
  - `boot.ts` also sets `SOFA_INITIAL_PROMPT=1` when it opens Pi with a prompt. `pi-bridge` refuses messages until that prompt has started: Pi submits it after `session_start` without `deliverAs`, so it would fail, and be lost, if a message started a run first. Pi does not tell when that prompt fails or is only a command, so the refusals end 30 s after `session_start`, or 10 s after its `input` event. Without a model at `session_start`, there are none, as Pi refuses the prompt at once.
  - In `pi-bridge`: track `deliveredIds` in memory (deduping at-least-once retries if HTTP `/ack` failed after delivery). Refuse delivery (`ok: false`) if `(!isBusy && !ctx.isIdle())` (compaction in progress) or `!ctx.model`; otherwise unconditionally call `pi.sendUserMessage(text, { deliverAs: 'followUp' })` inside `try/catch` (returning `ok: false` if `assertActive()` throws; verified in Pi `1.11.0` that `{ deliverAs: 'followUp' }` submits immediately when idle and safely queues if a turn starts mid-preflight, while omitting `expandPromptTemplates` prevents untrusted text from triggering `/commands` or templates).

### 5. CLI (`apps/cli`)

| Command | Behavior |
| --- | --- |
| `sofa wake <workspace> [--json]` | Calls `POST /v1/workspaces/${encodeURIComponent(workspace)}/wake` (with `.`/`..` guard), upserts into `workspaces.json` cache (INF-62), prints `"Workspace <name> is already running"` if `state === 'running'`, else `"Waking workspace <name> (state: <state>)"` (or JSON). |
| `sofa sleep <workspace> [--json]` | Calls `POST /v1/workspaces/${encodeURIComponent(workspace)}/sleep` (retaining INF-62's `404 -> GET` fallback for older servers), upserts into cache, prints `"Workspace <name> is already asleep"` when `state === 'asleep'`, else `"Sleeping workspace <name>"` (or JSON). |
| `sofa attach [--ssh] [workspace]` | Allows `asleep` and `sleeping` workspaces into `sofa _connect` (failing fast on `404`, `archived`, `failed`, `proposed`). `_connect` sends `POST /wake` **once** while `sleeping` (re-sending only if state drops to `asleep`), waits for Enter/`q` on `409 SOFA_PAUSED`/`PROJECT_PAUSED` so the `☁` wrapper stays readable, waits through `sleeping -> queued -> starting -> running` (up to 5 min), and updates cache when running. |

## Key Decisions & Assumed Defaults

**Decisions:**
- **Include minimal `Message` table and FIFO delivery in INF-65:** Satisfies *"nothing sent to it meanwhile is lost"* end to end and makes Phase 3 desks (INF-72) and Phase 4 webhooks (INF-75) thin callers.
- **Drop `hasPendingMessages` from `POST /internal/report`:** `sofa-agent`'s tab-connect trigger + 10 s poll already delivers messages promptly on wake and while running without adding an `EXISTS` query on every pod heartbeat or a new report response schema.
- **Atomic `FOR UPDATE` transactions on `sleepWorkspace`, `sleepIfIdle`, `wakeWorkspace`, `sendMessage`, and `completeSleepingWorkspace`:** Eliminates idle-sleep races with keypresses/messages, concurrent `/sleep` `409`s, and lost wakes.
- **No-op on `Workspace` when `wakeRequested` is already `true` while `sleeping`:** Prevents repeated wakes/messages from resetting `updatedAt` and livelocking the reconciler's 2 s `sleeping` recency guard.
- **Always pass `{ deliverAs: 'followUp' }` to `pi.sendUserMessage()` (refusing during compaction or missing model):** Eliminates the idle-to-busy race while preserving FIFO order and blocking prompt-template expansion.
- **Filter `#{pane_dead} == 0` on `SIGTERM` in `bin/boot.ts` and poll `tmux session_activity` every 10 s:** Prevents signaling recycled PIDs from dead `remain-on-exit` panes and eliminates the 60 s idle blind spot.

**Assumed defaults:**
- **Idle timeout:** `30` minutes (`SOFA_IDLE_SLEEP_MINUTES`, validated integer `>= 1`).
- **Timers:** `3 s` reconciler poll while any workspace is `sleeping`, `2 s` `sleeping` missing-pod recency guard, `10 s` `sofa-agent` activity + message poll, and `5 s` graceful pane shutdown wait inside `terminationGracePeriodSeconds: 30`.
- **Waking respects pause switches:** `POST /wake`, `POST /messages` (on `asleep`/`sleeping`), and `sleeping -> queued` refuse to start workspaces when `Settings.paused` or `Project.paused` is `true`.

## Acceptance Criteria (Test Gate)

**Automated checks & tests (`nat-e/sofa`, `pnpm check` & `pnpm test`):**
- [ ] **Migration & schema:** `prisma db migrate --no-advance-ref` and `prisma db verify` pass on Postgres 18 for `Workspace.wakeRequested` and `Message` (`onDelete: Cascade`).
- [ ] **Sleep, wake, idle & message integration (Postgres 18 + fake `WorkspaceCluster`):**
  - `POST /sleep` transitions `running -> sleeping`, clears `tokenHash`, `sshHostPublicKey`, `agentState`, `waitingFor`, calls graceful `deletePod` (keeping PVC), returns `200` idempotently on `sleeping`/`asleep` (including concurrent `/sleep` calls), and returns `409 WORKSPACE_NOT_SLEEPABLE` on `queued`/`starting`/`failed`/`archived`.
  - Atomic `sleepIfIdle` sleeps a `running` workspace after `idleSleepMs` with `agentState IN ('idle', 'done')` and no pending messages; does NOT sleep when `agentState` is `waiting`/`error`/`working`/`background`, or when a concurrent keypress report or `POST /messages` updates the row.
  - `sleeping` holds a slot until Pod is gone; once gone (past 2 s recency guard), transitions to `asleep` and starts a waiting 5th `large` workspace; `fastPollRequested` triggers 3 s polling even when `/sleep` arrives mid-reconcile.
  - `POST /wake` or `POST /messages` while `sleeping` sets `wakeRequested = true` without livelocking `updatedAt` on repeated calls; once Pod stops, reconciler transitions `sleeping -> queued` directly, reuses `PVC/ws-<id>`, and serves pending `Message`s via `GET /internal/messages` until `POST /internal/messages/:id/ack` (`200` idempotent on repeat ack, `401` if token revoked, `404` for wrong workspace or invalid UUID).
  - Pause switches return `409` on `/wake` and `/messages` for `asleep`/`sleeping`; pausing mid-`sleeping` transitions to `asleep`.
- [ ] **Pod & CLI unit tests (`packages/pod`, `apps/cli`):**
  - `sofa-agent` polls `readActivitySec()` every 10 s (keeping cursor on `null` or failed report), sets `activity: true` when any tab is `working`/`background` even while another is `done`, delivers messages strictly FIFO to `primary` tab (aborting batch on `ok: false`/timeout/ack error), and does not fire spurious reports when equal-urgency tabs differ only in `primary`.
  - `pi-bridge` refuses delivery (`ok: false`) while compacting (`!isBusy && !ctx.isIdle()`) or `!ctx.model`, calls `pi.sendUserMessage(text, { deliverAs: 'followUp' })` (never `expandPromptTemplates: true`), deduplicates `deliveredIds`, and preserves `AgentConnection` reconnect state when sending acks.
  - `bin/boot.ts` skips `pane_dead != 0` panes and shuts down live pane PIDs, `tmux`, `sofa-agent`, and `sshd` cleanly on `SIGTERM`.
  - CLI tests cover `sofa wake` (waking + already running + cache update), `sofa sleep` (sleeping + already asleep + fallback + cache update), and `sofa attach` / `_connect` (single `/wake` while `sleeping`, Enter/`q` wait on `409` paused).

**Live end-to-end verification on `klabs-kflix-2770800`:**
- [ ] **Sleep & wake preservation (Watch Club + 0-repo life project):** Create uncommitted and untracked files, a Pi chat turn, and a Postgres row; sleep via `sofa sleep` (and `Ctrl+d` in `Alt+s`); confirm Pod `ws-<id>` terminates cleanly (0 Postgres corruption), `PVC/ws-<id>` remains, old token gets `401`, and slot is freed; wake via `sofa attach` (and `Enter` on an already-open mosh wrapper) and verify files, Pi chat (`pi --continue`), and Postgres row are all restored.
- [ ] **Idle auto-sleep with open mosh & noisy `dev` stack:** Leave a workspace attached over mosh with `dev` logging continuously and no keypresses; confirm it transitions to `asleep` after 30 minutes and pressing `Enter` in the open terminal wakes and reattaches it.
- [ ] **Message during `sleeping`:** Trigger `sofa sleep`, immediately `POST /v1/workspaces/<ws>/messages` while `state === 'sleeping'`, and confirm the workspace automatically re-queues after pod exit and delivers the message into the first Pi tab once `running`.

**High-risk areas (human diff check required):** `FOR UPDATE` transaction ordering between `sleepIfIdle`/`completeSleepingWorkspace` and `wake`/`sendMessage`/`recordReport`, token revocation on `running -> sleeping`, PVC preservation on all sleep paths, live-pane `SIGTERM` shutdown in `bin/boot.ts`, and `pi.sendUserMessage` never expanding prompt templates on untrusted message text.
