# Sofa: software factory

**Status:** Approved
**Date:** 2026-12-25

> **Review Notes**
> - **Triage never starts work by itself.** It proposes, and I run `sofa approve`. Sentry errors and public comments can contain an attacker's text, and a task has a repo token and dev secrets. One rule for every source is also the simplest. The cost: a Sentry issue becomes a pull request only after my yes.
> - **Previews need a domain of their own**, bought before phase 2 and added to the Cloudflare account that holds `k-labs.io`. It's written `<preview-domain>` here.

## Goal & Outcome

Pi sessions run in pods on my Hetzner server instead of my Mac. I open one from the same `Alt+s` picker as my local tmux sessions, and it looks and behaves like a local one. GitHub, Linear and Sentry events, and schedules, can start workspaces without me. Code projects and life projects (accounting, assistant) use the same system.

## Scope & Non-Goals

**In scope (v1):**

- Control plane, `sofa` CLI, workspace pods on the `kflix` server
- Attaching with mosh over Tailscale, and the `agent-tmux` and tmux changes
- Preview URLs, Expo included
- Sleep and wake
- Metorial tools and skills through one endpoint, with private factory tools added to it
- Events, triage, scheduled jobs, inbox and phone alerts
- iPhone and Android phones that a Mac lends to workspaces, my Galaxy S22 included, and app builds on it ([INF-79](specs/2026-12-26-inf-79-phones-from-a-mac.md), [INF-80](specs/2026-12-27-inf-80-galaxy-s22.md))

**Out of scope, each with its own spec later:**

- Mobile web app
- Overflow to Hetzner cloud servers, and a shared remote build cache
- Real Chrome on the Mac
- Long-term memory for life projects, and search over past sessions
- Moving a running workspace between the Mac and a pod
- Projects that need Docker itself, such as `metorial-enterprise`: their pods would run in small virtual machines, chosen per project
- Metorial's AI gateway: Pi uses the three subscriptions directly

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph mac [Mac]
    AT[agent-tmux, Alt+s] --> CLI[sofa CLI]
  end
  subgraph phones [Mac that lends phones]
    HOST[sofa-mac, Simlock worker]
  end
  subgraph cloud [Internet]
    MET[Metorial Cloud]
    CF[Cloudflare Tunnel]
  end
  subgraph klabs [klabs cluster]
    GW[gateway pod]
    API[control plane + Outpost]
    PG[(kflix Postgres)]
    POD[workspace pods]
  end
  CLI -->|Tailscale| GW
  HOST -->|Tailscale| GW
  GW -->|API| API
  GW -->|tmux, over SSH| POD
  CF -->|webhook, previews| API
  API --> PG
  API -->|create, delete| POD
  API -->|preview proxy| POD
  POD -->|state, tokens, MCP| API
  API -->|MCP| MET
  MET -->|events| CF
```

| Part | Owns | Must not |
| --- | --- | --- |
| **Control plane** | Projects, workspaces, schedules, event rules, limits, model tokens, preview proxy, private tools | Run AI or project code |
| **Workspace pod** | Work tree, tmux, Pi, the project's dev stack and every service it needs | Hold a refresh token, or reach the cluster API or other apps |
| **`sofa-agent`** (one process per pod) | Reporting state, fetching tokens, writing `auth.json`, receiving messages | Contain factory rules |
| **`pi-bridge`** (Pi extension, one per tab) | Telling `sofa-agent` what Pi is doing, delivering messages to Pi, loading skills | Talk to the control plane |
| **Gateway pod** | Joining Tailscale, running mosh, forwarding to the API and to pods' tmux | Have cluster rights, or give a shell of its own |
| **Metorial Cloud** | Service logins, tool filters, skills, events from services | Reach the cluster, other than by webhook |
| **`sofa` CLI** | Everything remote: API calls, attaching, the local tmux wrapper | Be needed for local sessions |
| **`agent-tmux`** | One picker for local and remote workspaces | Know about HTTP, pods or tokens |

The Outpost runs inside the control plane, not as a service of its own: it holds no rules, so a separate one would only add a hop.

### Stack

One pnpm and Turborepo monorepo in `~/dev/nat-e/sofa`: TypeScript 7, Hono 5, Prisma 8 on Postgres, Zod 4, Vitest 5, Biome.

```
apps/api            control plane (Node 26)
apps/cli            sofa CLI (compiled with `bun build --compile`)
apps/mac            sofa-mac, which builds apps on a Mac
packages/contract   Zod schemas of the REST API and of a project's YAML
packages/pod        sofa-agent and pi-bridge
images/workspace      workspace image
```

`klabs` holds the manifests and Terraform, deployed by Argo CD from `main`. `chezmoi` holds the dotfiles.

The control plane is one process that owns three separate ports: public (webhook and previews), private (`/v1`, for the gateway), and internal (for pods). The cluster's rules decide who reaches each.

## Workspaces

A **workspace** is one remote working environment: a pod with its files, its tmux session, its services and one or more Pi tabs. The word "session" is left for Pi's chats and tmux.

| Kind | Started by | Branch | Ends |
| --- | --- | --- | --- |
| **task** | Me, or a proposal I approve | Its own | When I remove it, or 7 days after its pull request closes |
| **desk** | Me, one per project | Default branch | When I remove it. For questions, planning, life projects |
| **triage** | An event | Read-only checkout, no write token | By itself, once it has decided |
| **job** | A schedule | Its own, if it has a repo | By itself. Kept 7 days if it failed |

```mermaid
stateDiagram-v2
  [*] --> queued
  [*] --> proposed: suggested by triage
  proposed --> queued: sofa approve
  proposed --> archived: dismissed
  queued --> starting: slot free
  starting --> running
  starting --> failed
  running --> sleeping: idle
  running --> failed: pod gone, or out of memory
  sleeping --> asleep: pod stopped
  asleep --> queued: attach or message
  failed --> queued: retry
  running --> archived
  asleep --> archived
  failed --> archived
  archived --> [*]
```

- **What Pi is doing** is a second, separate value: `idle`, `working`, `background`, `waiting`, `done` or `error`, the same as in `agent-tmux`. `sofa-agent` watches every tab and reports only the most urgent, so the database doesn't know about tabs.
- **Slots** are counted from the database, for each project's `maxWorkspaces`: `starting`, `running` and `sleeping` hold one. A desk needs none.
- **Kubernetes decides whether a workspace fits** on a server, from the CPU and memory its project requests ([INF-81](specs/2026-12-26-inf-81-project-resources.md)). One that finds no room for 5 minutes is `failed`, with the reason.
- **A message or attach while `sleeping`** is stored, and the workspace goes back to `queued` as soon as the pod has stopped. Nothing is lost.
- **A loop compares the database with the cluster** every 30 seconds. A pod that disappeared makes its workspace `failed`, frees the slot and alerts me. Pods and volumes without a workspace are deleted. Names come from the workspace's ID, so repeating a step is safe.

### Desks

`sofa desk <project>` opens the project's desk, and creates or wakes it if needed. A desk only runs Pi: it has no services, dev stack, previews or prepared copy, and always the same small resources ([INF-72](specs/2026-12-25-inf-72-project-desk.md)). It only runs the setup command of a project that needs no more than that.

It can read what other workspaces of its project last said, also while they sleep: `sofa-agent` reports the start of Pi's last answer after each run.

### Starting

1. The control plane takes a slot, then creates the volume and the pod.
2. **Before I can type:** clone the project's prepared copy, fetch, create branches, apply the dotfiles, write Pi's config and tokens, start tmux and Pi.
3. **Meanwhile:** the services start, then a second tab runs the project's setup command and its dev stack.

### Services

A project lists the services it needs, such as a database, as container images. They run next to the workspace in the same pod, like a Compose file run by Kubernetes, and are reached on `localhost`. **Sofa doesn't know what any of them is.** A project without services lists none.

- **Each workspace has its own**, so an agent can break its database or change its catalog without affecting another workspace.
- **process-compose still runs the project's own code**, as it does today.
- **Every container runs as the same normal user**, with no root (tested on my Mac with Watch Club's five images; Radarr and Sonarr also need a writable `/run`). The services' data sits in the workspace's volume, so it can be copied and survives sleep.
- **Limits in v1:** no `docker` command, so a project that builds images or starts containers in its tests doesn't work. Changing the list takes effect when the workspace next starts. An agent can't restart a service; Kubernetes restarts one that crashes. A restart tool can come later.

### Prepared copy

Filling the services with data is the slow part, so it's done once, ahead of time. Every night, and on request with `sofa prepare`, a job per project:

1. starts from the previous copy, with the services running and the default branch checked out;
2. runs the project's setup command: install, migrations, seed. It must wait for the services it needs, as in a workspace;
3. stops the services cleanly and saves the whole volume, built folders and services' data included.

A copy replaces the last one only if its setup succeeded. Workspaces mount it read-only and clone it with copy-on-write, falling back to a normal copy. Without one, a workspace runs the full setup itself.

The setup command also runs in each workspace, on its branch, so it must be safe to repeat and quick when little has changed.

### Sleeping

A workspace sleeps after 30 minutes without a key press and with every tab `idle` or `done`. An open connection doesn't count, as mosh stays connected for days with the laptop closed. Neither does the dev stack. A build of its own that runs on the Mac keeps it awake.

The pod is deleted and its volume stays until the workspace is archived, so waking restores files, uncommitted changes, chats and the services' data. Running processes and extra tabs are lost.

Volumes are backed up nightly to Hetzner Object Storage by a job outside the pods, as the storage key opens every bucket, production backups included. The services' data is left out: copying a running database gives a broken file, and the prepared copy can replace it.

## Attaching

`sofa attach <workspace>` wakes the workspace, opens a local tmux session named `☁ <name>` with its status bar off, and connects with mosh to the gateway, which opens the pod's tmux.

- **Mosh is the default.** Tested from my Mac to a pod on `kflix`, typing in Pi: letters appear at once with mosh and after about 83 ms with SSH. It also survives sleep and network changes.
- **`sofa attach --ssh`** uses SSH to the same tmux, for what mosh can't carry: images, and links whose address is hidden behind text.
- **The gateway** accepts my key only, and only runs the command that opens a workspace. It runs Tailscale without network rights: a pod receives mosh's UDP traffic that way too (tested).
- **When a workspace falls asleep** with a terminal still open, that terminal says so, and Enter wakes it.
- **`Alt+s`** lists local sessions and remote workspaces together, by urgency. `agent-tmux` calls `sofa ls --tsv`, hides the `☁` wrappers from its own list, and passes `sofa:` entries to `sofa attach`.
- **`Ctrl+d`** in the picker puts a remote workspace to sleep. Only `sofa rm` archives one.
- **Keys:** in a `☁` workspace, local tmux passes every key to the pod except `Alt+s`. It's set for that workspace only, so other terminals aren't affected.
- **Offline:** `sofa ls --tsv` and `sofa status` read a local cache and refresh it in the background, so they never wait for the network.

### tmux settings that mosh needs

Mosh hides some of the terminal from tmux, so `dot_tmux.conf` sets these when `SOFA_WORKSPACE` is set (all tested):

- **Colours:** Pi asks the terminal for its colours, and draws no panel backgrounds without an answer. `window-style` and `pane-colours` make tmux answer, with the same theme as Ghostty.
- **Copying:** mosh drops a copy that doesn't name the clipboard. A `terminal-overrides` entry for `Ms` names it.
- **Exact colours and links:** `terminal-features` turns on `RGB` and `hyperlinks`.

### Dotfiles and Pi updates

- **Config changes** (settings, models, `AGENTS.md`, skills, tmux) come from my `chezmoi` repo when a workspace starts. `sofa sync [workspace]` or `sofa sync --all` applies them to running ones, then reloads tmux and Pi, once Pi is idle.
- **Pi and its extensions** are the last layers of the workspace image. A push to `pi-extensions` or a version bump in `images/workspace/pi.json` rebuilds those only. New and woken workspaces use it; `sofa sync` never changes it.
- **In pods, chezmoi skips encrypted files and scripts**, which install Homebrew and ask for a passphrase. `dot_tmux.conf` skips tmux-resurrect and tmux-continuum when `SOFA_WORKSPACE` is set: a pod would otherwise try to restore my local sessions. The shell config skips Homebrew when it isn't installed.

## Data Model & Interfaces

Plain columns and tables, no JSON. Each table is built in the phase that first needs it.

**Projects** (phase 1)

```mermaid
erDiagram
  Project ||--o{ Repo : has
  Project ||--o{ Service : needs
  Project ||--o{ Preview : exposes
  Service ||--o{ ServiceVariable : has
  Service ||--o{ ServiceMount : has

  Project { string id PK
    string name
    string cpuRequest "reserved, services included"
    string memoryRequest
    string cpuLimit "null: no limit"
    string memoryLimit
    string storage "a hard limit"
    string setupCommand
    string devCommand
    string instructions
    string secretName "a Kubernetes secret, never its value"
    string readToolsUrl
    string writeToolsUrl
    string deskToolsUrl "the write tools when null"
    int maxWorkspaces
    datetime preparedAt
    string prepareError
    string preparedRunId "the current copy"
    enum prepareRequest "incremental, fresh"
    string preparingRunId
    datetime preparingStartedAt
    string prepareTokenHash
    boolean paused }
  Repo { string name
    string url
    string defaultBranch
    enum access "read, branches, direct"
    int position "the first is the start folder" }
  Service { string name
    string image "pinned to a version" }
  ServiceVariable { string name
    string value "no secrets" }
  ServiceMount { string path "in the service"
    string folder "in the workspace volume" }
  Preview { string name
    int port }
```

- `direct` access lets a desk commit to the default branch: a life project's notes.
- The Metorial tokens are not in the project's secret, which its pods can read: they are in `Secret/sofa-metorial`, in the namespace `sofa`, which only `sofa-api` gets.
- **Editing:** `sofa project edit` opens the project as YAML in my editor, checks it, then saves it to these tables in one transaction. A change applies when a workspace next starts.
- **Deleting:** `sofa project rm` deletes a project once all its workspaces are removed, with the history of these: their names, prompts, messages and builds. The Mac stops a build that still runs, and deletes its files.
- **No history of changes.** The nightly database backup covers mistakes, and `sofa project export` gives a file to keep in Git.

**Workspaces** (phase 1, then the phases shown)

```mermaid
erDiagram
  Project ||--o{ Workspace : has
  Workspace ||--o{ WorkspaceBranch : "works on"
  Workspace ||--o{ Message : receives
  Workspace ||--o{ WorkspaceLink : "is about (phase 4)"
  Project ||--o{ Schedule : "has (phase 3)"
  Schedule |o--o{ Workspace : "starts (phase 3)"
  Project ||--o{ EventRule : "has (phase 4)"

  Workspace { string id PK
    string name
    enum kind
    enum state
    enum agentState
    string waitingFor
    string lastOutput "the start of Pi's last answer"
    string prompt "first message to Pi"
    int version "stops two changes at once"
    string tokenHash
    string previewToken
    string failureReason
    datetime firstStartedAt
    datetime endedAt "failed or archived"
    datetime lastActiveAt }
  WorkspaceBranch { string repo
    string branch }
  Message { string text
    datetime deliveredAt }
  WorkspaceLink { enum source "github, linear, sentry, custom"
    string externalId "nat-e/watch_club#42"
    datetime closedAt }
  Schedule { string name
    string cron
    string timeZone
    string prompt
    int failuresInARow
    boolean paused
    datetime lastRunAt }
  EventRule { enum source
    string eventType
    string label "optional filter"
    string prompt
    int failuresInARow
    boolean paused }
```

Two tables stand alone:

- **`ProviderToken`** (phase 1): provider, encrypted access and refresh tokens, expiry, and whether it needs a new login.
- **`ReceivedEvent`** (phase 4): the sender's event ID and when it came, to ignore repeats.

**Why `Message`:** a workspace may be asleep when something is sent to it, such as a review comment or a note from a desk. The message is stored, the workspace wakes, and Pi gets it. Messages go to the first tab.

**Why `WorkspaceLink`:** it says which outside thing a workspace is about: a pull request, a Linear ticket or a Sentry issue. When a new comment arrives on that pull request, the link is how Sofa finds the workspace to wake, rather than starting a second one.

- A link is unique while open, so an issue has at most one open workspace. It's saved in the same transaction as the workspace, which also covers fifty alerts arriving at once. A proposal takes over the links of the triage that made it.
- After triage ignores an issue, its next alerts are ignored for 7 days.
- A project has at most one open desk.

### Inbox

`sofa inbox` isn't stored: it lists what needs me now, from the tables above. That's workspaces that are `proposed`, `waiting` or `failed`, paused schedules and rules, failed prepared copies, and providers that need a login. An item leaves the list when I deal with its cause.

### Example

Watch Club's resources and services, as `sofa project edit` takes them:

```yaml
resources:
  requests: {cpu: 250m, memory: 3Gi}
  limits: {memory: 8Gi}
  storage: 25Gi
services:
  - name: db
    image: postgres:18.3-trixie
    mounts: [{path: /var/lib/postgresql/18/docker, folder: services/db}]
  - name: radarr
    image: lscr.io/linuxserver/radarr:6.2.1
    mounts:
      - {path: /config, folder: services/radarr}
      - {path: /media, folder: watch_club/tmp/catalog}
  # and Sonarr, Sportarr, Chaptarr
```

Triage uses the project's read-only tools. The other kinds use its write tools, or the read-only ones if there are none. A desk uses its desk tools first, if there are some.

### API

JSON. `/v1` changes only add fields: the CLI ignores those it doesn't know, and the API refuses a CLI below its minimum version with a clear message.

| Port | Routes |
| --- | --- |
| **Private**, through the gateway | `projects`, `projects/:name/{desk,prepare,pause,resume}`, `workspaces`, `workspaces/:id/{approve,dismiss,wake,sleep,messages,links}`, `schedules`, `event-rules`, `events` (my own scripts), `inbox`, `providers`, `providers/:provider` |
| **Internal**, workspace pods with their own token | `report`, `messages`, `provider-tokens`, `git-credential`, `mcp` |
| **Public** | `POST /webhooks/metorial` on `sofa.k-labs.io`, and previews on `<preview-domain>` |

A workspace's token is created when its pod starts and stops working when it sleeps or is archived.

### CLI

`sofa projects`, `project {new,edit,export,rm}`, `new <project> [brief]`, `desk <project>`, `ls [--tsv]`, `attach`, `sleep`, `wake`, `rm`, `sync`, `inbox`, `proposals [workspace]`, `approve`, `dismiss`, `schedules`, `rules`, `prepare <project>`, `urls`, `status`, `pause <project>`, `resume <project>`, `providers`, `login <provider>`, `logout <provider>`. Picking uses `fzf`.

## Model subscriptions

I sign in to Claude, Codex and Gemini once with `sofa login`, separately from my Mac. Only the control plane refreshes, under a database lock per provider.

```mermaid
sequenceDiagram
  participant P as Provider
  participant C as Control plane
  participant A as sofa-agent
  participant Pi
  C->>P: refresh, well before expiry
  P-->>C: access token, new refresh token
  C->>C: save both at once
  A->>C: ask for tokens
  C-->>A: access tokens only
  A->>A: replace auth.json in one step
  Pi->>A: next request reads the new file
```

- Pi reads `auth.json` again when it changes, so a workspace can run for weeks. Access tokens last about 1 hour (Gemini and OpenAI OAuth) and 8 hours (Claude).
- `auth.json` in a pod has no usable refresh token. If `sofa-agent` stops, Pi fails with an error rather than breaking the login for every workspace.
- If the control plane dies between the provider's answer and the save, that login may be lost. It can't be fully prevented, so it must be cheap: a refused refresh stops retrying, alerts me once, and `sofa login` repairs every running workspace.

## Tools, skills and events

Pi has one MCP server configured: the Outpost, in the control plane. Metorial's tool filters decide what each endpoint offers.

**Private tools.** Metorial Cloud can't call into the cluster. The factory's tools are defined in Metorial as custom providers, so a project's endpoint and its filters decide who gets them, as for any tool. The Outpost answers their calls itself, so they never go through Metorial. It knows the workspace from its token, which it removes before forwarding anything to Metorial.

| Tools | Do | Meant for |
| --- | --- | --- |
| `workspace_propose` | Suggest a workspace, which I approve | Triage, jobs |
| `workspace_list`, `workspace_read`, `workspace_start`, `workspace_message`, `workspace_wake` | Follow and start work in the caller's project | Desks |
| `schedule_*` | Manage the caller's project's schedules | Desks |
| `phone_*`, `app_build*` ([INF-79](specs/2026-12-26-inf-79-phones-from-a-mac.md), [INF-80](specs/2026-12-27-inf-80-galaxy-s22.md)) | Test mobile apps on phones that a Mac lends | Projects with a mobile app |

A tool only ever acts in the project of the workspace that calls it. None starts a task in a project that has 10 open ones.

Their definitions are in `packages/contract`, and `METORIAL_API_KEY=… pnpm --filter @sofa/metorial publish-tools` publishes them to Metorial.

An agent can never change a project's settings: a desk reads outside text too, and the settings decide repos, commands and secrets. Private tool calls are written to the logs, which the cluster already collects.

**Skills.** Pi doesn't read skills over MCP, so `pi-bridge` asks the endpoint for them, adds their names and descriptions to the prompt, and loads one when Pi asks. This needs a Metorial token tied to a single consumer. Pi's own and the repo's skills still work.

### Events

GitHub, Linear and Sentry events reach Metorial, which posts them to the webhook. My own scripts call `events` on the private API, or `sofa event`: Metorial's custom providers can't receive webhooks.

A workspace gets its links from `sofa new --link`, or when a pull request opens from its branch. `sofa rules` manages the rules of projects ([INF-75](specs/2026-12-26-inf-75-events-and-webhooks.md)).

```mermaid
flowchart TD
  E[Signed event, under 5 minutes old] --> D{Seen before, or caused by Sofa?}
  D -->|yes| X[Drop]
  D -->|no| L{Open workspace with this link?}
  L -->|yes| W[Store a message, wake it]
  L -->|no| T{Rule matches?}
  T -->|no| N[Log only]
  T -->|yes| Q[Queue a triage workspace]
  Q --> R{Triage decides}
  R --> I[Ignore]
  R --> P[Proposed workspace]
  P -->|sofa approve| S[Task, draft pull request]
```

CI results are used only once the whole run is complete, and only if it failed.

**Limits**, enforced by the control plane:

- `maxWorkspaces` of a project; the rest wait in a queue
- 2 hours for a triage or job
- 5 wake-ups in a row by events, without me, then the workspace stays asleep and alerts me
- 3 failures in a row pause a schedule or rule
- One pause switch per project

**Alerts.** Anything new in the inbox sends a push notification through `ntfy`, with the workspace's name but no content.

## Security

Code and text in a workspace are untrusted.

- **Network:** workspace pods reach the internet, DNS and the control plane's internal port. Nothing reaches a pod except the gateway and the preview proxy, so a service with a weak password is only exposed to its own workspace. Private addresses, other apps and the cluster's own machines are blocked, their public addresses included: the Kubernetes and Talos APIs listen there.
- **Isolation:** own namespace, normal user, no added rights, no cluster token. The 60 TB array is never mounted.
- **Memory:** each project sets the request and limit of its workspaces. They have the lowest priority, so they are stopped first. Only realistic requests keep the server from running out. The `kflix` Postgres has no memory request today, which makes it an early target for the kernel: it gets one.
- **Disk:** a hard limit per workspace. Workspace volumes go on the server's system partition (`/var`, about 190 GB), which has XFS quotas on. The apps' partition has them off, doesn't let programs run, and holds the `kflix` Postgres.
- **GitHub:** a GitHub App installed on chosen repos, never `klabs`, whose CI is cluster admin. Workspaces get one-hour tokens for their project's writable repos. Triage gets read-only ones.
- **The Mac that lends phones** runs the apps and builds of projects whose agents have those tools, as my laptop does today. It calls out to the cluster, which has no route to it.
- **What an agent can still leak:** the model access tokens, its repo token and the project's dev secrets, for as long as they're valid. No production secret goes into a pod.

**Previews** are at `https://<name>-<token>.<preview-domain>`, with a random 128-bit token per workspace and no login, so Expo and my phone can open them. They're on their own domain so that a preview page can't act on Argo CD or Grafana with my login. The proxy carries WebSockets, for live reload, and sends `Referrer-Policy: no-referrer`. Logs leave the token out.

Pods get each address as `SOFA_PREVIEW_URL_<NAME>`.

## Changes in other repositories

- **Tailscale policy:** let my devices reach the gateway's tag on SSH and mosh's ports (`udp:60000-61000`). The policy denies everything it doesn't list.
- **`klabs`:**
  - Remove `kflix-llm`.
  - Add the `sofa` app, with a namespace for workspaces; a database in the `kflix` Postgres for the control plane.
  - Add a storage class on the system partition, which enforces sizes and deletes its volumes; a priority class; a memory request for the `kflix` Postgres.
  - Add `sofa.k-labs.io` for the webhook path only, and `*.<preview-domain>`. The preview route needs `timeouts.request: 0s`, as the gateway cuts responses after 15 seconds.
- **`watch_club`:** its worktree and catalog scripts call `docker compose` and work out ports per worktree. They need a mode for services that already run on fixed ports, one setup command that is safe to repeat, and a web dev server that accepts the preview address.
- **`chezmoi`:** `agent-tmux`, `dot_tmux.conf` and the shell config, as above.

## Key Decisions & Assumed Defaults

**Decisions:**

- **One pod per workspace**, not one shared pod: separate memory, ports and secrets, and nothing left behind when it ends.
- **`kflix` only**, for now: no extra cost and no server to start. It shares a machine with production apps, hence the limits.
- **Mosh by default, SSH as an option:** the server is about 80 ms away, and mosh hides that. The cost is no images or hidden links, and the tmux settings above.
- **One gateway on Tailscale**, not one Tailscale container per workspace: one access rule, no wait to join, and pods that run untrusted code stay off my network.
- **Services in the workspace's pod**, not one stack shared by the server: nothing specific to a project in Sofa, and full isolation. The cost is memory, about 1.4 GB per Watch Club workspace when idle (measured on my Mac).
- **Kubernetes runs the services**, not Docker inside the pod, which would need near-full control of a server that also runs production apps.
- **Tailscale for everything private**, so only the webhook and previews are public.
- **Metorial Cloud with an Outpost**, not self-hosted: no extra server. The control plane logs private tool calls, as Metorial doesn't see them.
- **All three subscriptions directly**, Gemini included. Google's terms forbid using Antigravity logins this way and it can suspend access: accepted.

**Assumed defaults** *(overrule during review)*:

- Sleeping workspaces keep their volume rather than being packed into object storage: less code, and repos and life projects work the same way.
- pg-boss, a queue on Postgres, runs queues and schedules: no Redis.
- Node 26 runs the control plane. Bun only compiles the CLI.
- Biome rather than ESLint, whose TypeScript plugin doesn't fully support TypeScript 7 yet.
- The workspace image is public and holds no secrets, as the cluster has no registry login.
- `show_secret` in a pod copies through the terminal. `load_secrets` can't decrypt there, as pods have no age key.

## Build order

| Phase | Build | Done when |
| --- | --- | --- |
| **0. Tests** | Throwaway tests, below. No Sofa code | Each has a written answer, and the spec is updated |
| **1. Core** | Control plane, CLI, pods with services, attaching, tokens, `Alt+s`, crash handling | I work a full day on Watch Club in a pod, with all three subscriptions |
| **2. Daily use** | Prepared copy, previews and Expo, sleep and wake, backups | I choose it over local worktrees |
| **3. Tools** | Outpost, private tools, skills, desks, schedules, life projects | I create a schedule by asking a desk |
| **3b. Phones** | Phones and builds from a Mac, as tools. Needs the Outpost | An agent tests its change to Watch Club's app on both phones |
| **4. Events** | Webhook, triage, proposals, alerts | A Sentry issue becomes a draft pull request with one `sofa approve` |

### Phase 0: throwaway tests

Only what could change the design. In this order, as a failure early on makes later ones pointless.

| | Test | Passes when | If it fails | Status |
| --- | --- | --- | --- | --- |
| **1** | **Watch Club in one hand-made pod** on `kflix`: five services, Rust build, web app, headless Chrome, all as a normal user | Everything runs within 8 GB of memory | Raise the limit and run fewer at once, or trim the catalog | **PASS** (2026-12-25) |
| **2** | **Disk limit** on the system partition | A pod that fills its share gets an error, others don't notice, and programs run from it | Turn quotas on for the apps' partition, which changes the server's setup. **No workspace runs without a hard limit** | **PASS** (2026-12-25) |
| **3** | **Prepared copy:** clone a ready Watch Club, services' data included | Pi can be typed in within 20 seconds, and the clone takes little disk | Copy only the big folders, or accept a slower start | **PASS** (2026-12-25) |
| **4** | **Outpost:** Pi lists one private tool, defined as a custom provider in Metorial, next to other tools and calls it, under the name Metorial gives it; skills load | The private call never reaches Metorial | Two MCP servers in Pi's settings instead of one | **PASS** (2026-12-26) |
| **5** | **Second login** for Claude, Codex and Gemini | My Mac stays signed in, and a pod keeps answering across a token refresh | Share one login, refreshed by Sofa for the Mac too | **PASS** (2026-12-26) |
| **6** | **Expo** on my phone through an HTTPS address | The app opens and reloads on change | Previews for Expo over Tailscale | Pending |

Tests 1 to 3 share one pod and need no login, as Watch Club's repo is public. Tests 4 to 6 need me: a Metorial credential, three sign-ins and my phone. While doing 5, I note what Claude charges.

**Already known:**

- The server has 64 GB, of which about 41 are free without `kflix-llm`: room for 4 workspaces that each use 8 GB.
- **Test 1 (`INF-48`, 2026-12-25):** All 5 Watch Club services + 16-CPU Rust build + Vite + sandboxed headless Chromium run in one pod on `kflix` as UID `1000` under `restricted` PodSecurity and a pod-level `8Gi` memory limit (`spec.resources` works natively in K8s 1.35): 2.11 GiB peak anon / 3.19 GiB working set during `cargo build`, 1.62 GiB anon / 3.30 GiB working set all live, 0 OOMs/restarts. Postgres 18 needs a writable `/var/run/postgresql`; Radarr and Sonarr (`s6-overlay`) need `/run` owned by UID `1000` mode `0755` (created by a non-root `initContainer` on a shared `emptyDir` mounted with `subPath`).
- **Test 2 (`INF-49`, 2026-12-25):** `/var` (`/dev/dm-1`, 200 GiB XFS) has `prjquota`, `exec`, `projid32bit=1`, and `reflink=1` enabled. XFS project quotas enforce exact hard caps with immediate `ENOSPC`, isolate sibling pods, and allow executing binaries/scripts. Reflinks from a read-only prepared copy into a quota-limited workspace share physical blocks (0 extra host disk) while charging logical size against the workspace's project quota (so PVC size must cover prepared copy + headroom). On Talos, kubelet only stats `hostPath` paths under kubelet-visible mounts (e.g. `/var/mnt/...` or `machine.kubelet.extraMounts`). **Quota escape note (verified in INF-55):** a non-root UID 1000 pod without a user namespace can clear its own project ID via `chproj 0`; setting `hostUsers: false` on workspace pods (INF-57) blocks `chproj` with `EINVAL` while preserving quotas and reflinks.
- **Test 3 (`INF-50`, 2026-12-25):** Cloning a 3.7 GiB / 130k-file prepared Watch Club copy (with `node_modules`, Rust `target/`, and shut-down PG 18 data) via parallelized `cp -a --reflink=always` takes 4.6s (14.5s single-threaded) and adds 76 MB physical disk (2%). Boot from clone: ~5–7s to Pi ready (< 20s), ~9–11s to ready dev stack (< 60s).
- **Test 4 (`INF-51`, 2026-12-26):** Verified live against Metorial Cloud (`kotor-labs-966`) with `@metorial/mcp-proxy@0.1.1`, `@metorial/mcp-server@1.0.0-rc.12`, and real `pi mcp list`:
  - Function custom providers export `default createMcpServer({ name, version, tools: [McpTool.create(...)] })` from `@metorial/mcp-server`.
  - Combined Magic MCP Endpoints expose all servers under one Streamable HTTP URL, prefixing tool names as `<provider_slug_underscored>_<tool_name>` (e.g. `sofa_inf51_private_workspace_list`) while preserving the raw unprefixed name in `tool.title`, and injecting an `operationInfo` object property into `inputSchema.properties` (so local Outpost Zod validation must strip/ignore `operationInfo`).
  - Returning a JSON-RPC result from `mcpMiddleware` without calling `call(message)` answers private tool calls 100% locally (zero requests sent upstream to Metorial), while non-private tools forward normally to Metorial Cloud.
  - A thin front-door auth proxy in front of `McpProxy` must **stream** responses (never buffer SSE `GET` streams) and strip workspace/internal headers in `McpProxy.create({ fetch })` before forwarding to Metorial (`SOFA_WORKSPACE_TOKEN` never leaves `sofa-api`, and Metorial's Magic MCP token never enters workspace pods).
  - Real `pi mcp list` connects cleanly to the single Outpost endpoint, lists both private and Metorial Cloud tools together (including `metorial_skills`), and sees `offers resources` (for `INF-71`'s `--enable-skill-resources` `skill://` resources + `skills/list`/`skills/get`).
- **Test 5 (`INF-52`, 2026-12-26):** Verified live with isolated second logins for `anthropic` (`@gotgenes/pi-anthropic-auth`), `openai` (Pi OAuth for `gpt-6.2-sol`/`gpt-6.3-astra`), and `google` (`@cortexkit/pi-antigravity-auth@3.2.14` for `antigravity-gemini-4-neon`):
  - Second logins and forced OAuth refreshes (`expires: 1`) succeed on all 3 providers without signing out Nathan's Mac (`~/.pi/agent`).
  - Measured lifetimes and refresh rotation: `anthropic` ~8 h (`475m`, rotates refresh token), `openai` ~1 h (`57m`, rotates refresh token, carries `clientId` + `scopes`), `google` ~1 h (`60m`, reuses refresh token).
  - Live `pi --mode rpc` proved Pi re-reads atomically replaced `auth.json` on every request with `refresh: ""` (recovering from an invalid access token to a fresh one in the same Pi process with zero restart), fails cleanly if `expires` lapses with `refresh: ""` (never corrupting the shared login), and answers across all 3 providers with access-only credentials.
- Mosh works from my Mac into a pod, with Pi. The gateway's extra hop is tested when it's built, in phase 1.

## Acceptance Criteria (Test Gate)

**Daily use**

- [ ] `Alt+s` opens instantly with the network off, and shows the last known remote workspaces, each once.
- [ ] A new Watch Club workspace accepts typing in Pi within 20 seconds, and its dev stack is ready within 60 (with a prepared copy).
- [ ] A `☁` workspace shows one tmux bar, with my theme and tab keys. Shift+Enter, copying, Mermaid diagrams and panel colours work in Pi. `Alt+s` leaves it.
- [ ] Typing in Pi shows letters at once. `sofa attach --ssh` shows an image.
- [ ] Closing the laptop for 10 minutes, or changing network, returns to the same screen without a command. After an hour, Enter wakes the workspace.
- [ ] `ask_secret` works in a pod.
- [ ] The Expo app on my phone opens a workspace through its preview address and reloads on change.
- [ ] An agent borrows an iPhone and an Android phone, and tests its change to an app on them.

**Reliability**

- [ ] A workspace with uncommitted and untracked files sleeps and wakes with its files, chat and database. So does a life project without a repo.
- [ ] A workspace restores its files and chats from the nightly backup after its volume is deleted.
- [ ] Dropping the database or deleting a movie in Radarr in one workspace changes nothing in another, nor in the next new one.
- [ ] A failed nightly setup leaves the previous copy in use and shows in the inbox.
- [ ] A project with no services, and one with a different database, work without a change to Sofa.
- [ ] A message sent while a workspace is going to sleep is delivered after it wakes.
- [ ] Killing a pod, running it out of memory, or rebooting the server frees its slot and sends an alert.
- [ ] Restarting the control plane during a start leaves no orphan pod or volume.
- [ ] Two refreshes requested at once cause one call to the provider. A workspace older than the longest token life still answers.
- [ ] A refused refresh sends one alert. After `sofa login`, running workspaces answer again without a restart.

**Safety**

- [ ] My key on the gateway opens a workspace and nothing else: no shell, no forwarding elsewhere.
- [ ] From a pod, these fail: the Kubernetes and Talos APIs on every address, the production Postgres, another workspace's pod, services and token, and Tailscale addresses.
- [ ] A workspace that fills its disk gets an error, and Postgres keeps writing. One that uses too much memory is stopped, and Watch Club stays up.
- [ ] A workspace's token is refused once it's asleep or archived, and never appears in a request to Metorial.
- [ ] Triage can't start a workspace or push to a repo, even if the event's text asks for it. A desk can't change its project's settings.
- [ ] The same event sent twice counts once. Fifty Sentry alerts at the same time start one triage. An ignored issue doesn't start another for 7 days.
- [ ] An unsigned webhook, or one over 5 minutes old, gets 401 and starts nothing.
- [ ] Each limit works: a workspace above its project's `maxWorkspaces` waits, one that no server has room for fails with the reason, a job stops at 2 hours, the third failure pauses a schedule, and the pause of a project stops its new workspaces.

**High-risk areas (human diff check required):** token refresh and storage, network policy, permission table, disk limits on the production server, deletion of volumes, `klabs` Terraform.
