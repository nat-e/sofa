# Test mobile apps from a workspace, on phones a Mac lends

**Status:** Approved  
**Date:** 2026-12-26  
**Ticket:** [INF-79](https://linear.app/kotor/issue/INF-79/give-agents-iphones-and-android-phones-to-test-mobile-apps)

## Goal & Outcome

An agent asks for "an iPhone" or "an Android phone", gets a clean one, installs its app, uses it and gives it back. It can also build the app on a Mac. All of it is a set of MCP tools, given to a project's agents in Metorial like any other tool. An agent never learns which Mac it used, and Sofa never learns what an app is made with: Expo, Swift and Kotlin projects use the same tools.

The old MacBook Pro (Intel, macOS 15.8, Xcode 26.2) offers one iPhone simulator, one Android emulator and one build at a time.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):** the tools and their definition in Metorial, the waiting line, driving phones, builds on the Mac, a shelf of finished builds, the Mac's line in `sofa status`.
- **In scope (`nat-e/klabs`):** a Simlock gateway next to `sofa-api`, and its address on the tailnet.
- **Out of scope:**
  - Test suites on borrowed phones: these tools are for agents, and a script such as Watch Club's `pnpm test:e2e` would need its own way in.
  - Real phones, such as the Galaxy S22, and Apple Silicon Macs. Simlock lends both. A real phone would add a way to ask for one, and builds for a CPU other than the Mac's.
  - Builds in pods or in the cloud, and real Chrome on the Mac.
  - Watch Club's own change, in a ticket of its own: tools that install on an Intel Mac, for which its `mise.lock` has no `pnpm`.
- **Needs first:** Sofa on klabs with workspaces (INF-54, INF-57), and Metorial's tools in workspaces through the Outpost (INF-70). INF-68 isn't needed: a phone loads an Expo app's code through a tunnel, not a preview address.

## Architecture & Boundaries

**A tool has two halves.** Metorial holds its definition, in a custom provider called `sofa-phones`, so its filters and each project's Magic MCP endpoint decide which agents see it. The Outpost in `sofa-api` answers its calls, so that they never go through Metorial.

[Simlock](https://github.com/callstackincubator/simlock) starts, cleans and connects phones, and [`agent-device`](https://agent-device.dev) uses them (both MIT, by Callstack). Simlock's worker on the Mac calls out to its gateway in the cluster.

```mermaid
flowchart LR
  subgraph pod [Workspace pod]
    PI[Pi]
    AG[sofa-agent]
    DEV[the app's dev server]
  end
  MET["Metorial: which agent has which tools"]
  subgraph ns ["Namespace sofa"]
    API["sofa-api, with the Outpost"]
    SG[simlock gateway]
    TS["sofa-gateway (Tailscale)"]
  end
  subgraph mac [Mac]
    SW[simlock worker] --> PH[iPhone, Android]
    SM[sofa-mac] --> SH[(finished builds)]
  end
  PI -->|MCP| API
  API <-->|list of tools| MET
  API -->|agent-device, tunnel| SG
  API -->|the phone's requests| DEV
  AG -->|source of a build| API
  SW -->|calls out| TS --> SG
  SM -->|calls out| TS --> API
```

| Part | Owns | Must not |
| --- | --- | --- |
| Metorial | The definition of the tools, and who gets them | See a call or its answer |
| `apps/api` `phone-tools.ts` | Answering the tools' calls | Know Simlock or `agent-device` |
| `apps/api` `phone-manager.ts`, `phone-store.ts` | The waiting line, one loan per workspace and platform, taking phones back | Know models of phones, or how one is cleaned |
| `apps/api` `phone-driver.ts` | Simlock's API, `agent-device`'s Node client, tunnels to pods. The only file that knows either | Decide who gets a phone |
| `apps/api` `build-manager.ts`, `build-store.ts` | The line of builds and the shelf's index | Interpret a command, a label or an output |
| `apps/mac` (`sofa-mac`, new) | Running one build at a time, the folders of workspaces, finished builds | Touch phones, or decide anything |

**Dependency direction:** `apps/mac` depends only on `packages/contract`. Projects and pods depend on nothing new.

## Data Model & Interfaces

### 1. Tools

Defined once in `packages/contract/src/phone-tools.ts`, which the Outpost and the Metorial provider share.

| Tool | Does |
| --- | --- |
| `phone_borrow` | `{platform, full?, ports?}`. Lends a clean phone, or says the place in line. Asking again keeps the place. `localhost:<port>` on the phone reaches each of the `ports` in the workspace, such as the app's dev server and its backend |
| `phone_return` | `{platform}` |
| `phone_install` | `{platform, build}`: a finished build, by its ID |
| `phone_open` | `{platform, app?, url?, restart?}`. Starts an app or opens a link, and returns the screen as it is then |
| `phone_look` | `{platform, waitFor?, picture?}`. The screen's elements, each with a reference, once a text shows if asked, and a picture if asked |
| `phone_tap`, `phone_type`, `phone_scroll`, `phone_back` | Return what changed on the screen. `phone_type` can clear a field first, and submit it. `phone_scroll` takes a direction, and an element if there are several lists |
| `phone_logs` | `{platform}`: the app's recent logs and crashes |
| `app_build` | `{platform, command, output, repo?, folder?, label?}`. Returns a build's ID and state: one that has this label, or a new one |
| `app_build_status` | `{build}`: its state, place in line, and the end of its log |

- **Every call ends within 25 seconds**, as the Outpost stops one after 30. `phone_borrow`, `phone_look` and `app_build_status` wait up to 20 for something to happen.
- **The agent doesn't have to keep asking.** When a phone is ready or a build ends after a call said to wait, Sofa sends the workspace a message, like those of `POST /messages`. A `job` can't get messages, so it asks again.
- **The Outpost only answers a tool that Metorial listed for that connection**, under the name it was listed with, as Metorial can add a prefix. It keeps that list for a minute, and gets it first if a call comes without one, such as after a restart. Any other call goes to Metorial.
- **The provider in Metorial** is a hosted function that lists the tools, and answers a call with an error that says to connect through Sofa. A script creates its new version when a definition changes.

```mermaid
sequenceDiagram
  participant P as Pi
  participant A as sofa-api
  participant M as sofa-mac
  participant S as Simlock
  P->>A: app_build (label abc)
  alt already built
    A-->>P: build 7, finished
  else
    A->>P: sofa-agent, send the source
    M->>A: anything to do? (long poll)
    A-->>M: build 7 and its source
    M->>M: run the command, at low priority
    A->>P: message, build 7 succeeded
  end
  P->>A: phone_borrow (iPhone)
  A->>S: lease a phone, once it's this workspace's turn
  P->>A: phone_install (build 7)
  A->>S: install that file, from the Mac's disk
  P->>A: phone_open, phone_look, phone_tap
  A->>S: agent-device
  P->>A: phone_return
```

An Expo project passes its fingerprint as the label and rarely builds: the phone loads its code from the workspace. A Swift project passes none, and builds after each change.

### 2. Tables

```mermaid
erDiagram
  Workspace ||--o{ PhoneLoan : borrows
  Workspace ||--o{ Build : asks
  Project ||--o{ Build : has
  PhoneLoan {
    enum platform "ios, android"
    enum state "waiting, held, ended"
    boolean full "an iPhone with every iOS service"
    int ports "one row each, in PhoneLoanPort"
    enum cpu "set once held"
    string leaseId "Simlock's"
    datetime createdAt "the place in line"
    datetime heldAt
    string endReason }
  Build {
    enum platform
    string label "null: this workspace only"
    enum cpu "x86_64, arm64"
    string repo
    string folder
    string command
    string outputGlob
    enum state "uploading, queued, running, succeeded, failed, cancelled, expired"
    string outputPath "on the Mac"
    string error
    datetime lastUsedAt }
```

One open `PhoneLoan` per workspace and platform, and one `Build` per project, label, platform and CPU that's `uploading`, `queued`, `running` or `succeeded`, as partial unique indexes. A table, `LastMac`, keeps the CPU of the Mac that was last connected, for builds asked while it's off. Another, `BuildWaiter`, has the workspaces that get a message once a build ends, as several can wait for one with a label. A build also keeps the end of its log. Transactions lock a project, its schedule, the workspace, then a loan or build.

### 3. Routes

| Listener | Route | Does |
| --- | --- | --- |
| Internal | `POST /internal/builds/:id/source` | The source, from `sofa-agent`. The build goes from `uploading` to `queued` once it's complete, or fails after 2 minutes |
| Private | `GET /mac/next?wait=25&cpu` | The next build. Asking also ends as `failed` one that `sofa-mac` was running before it restarted |
| Private | `GET /mac/builds/:id/source` | The build is `running` once the Mac has all of it |
| Private | `POST /mac/builds/:id/log` | A part of the log and its offset. Answers `{cancelled}` |
| Private | `POST /mac/builds/:id/result` | Retried until received. Never changes a build that has ended |
| Private | `GET /mac/keep` | The workspaces and builds to keep, for an hour after they end. `sofa-mac` deletes the rest, except what it's building |

The Mac's routes are outside `/v1`, which checks the CLI's version. `PodCommand` gets a second type, `send-source`, over the long poll that `sofa sync` uses.

### 4. Phones

- **The line is in Postgres.** `phone-manager.ts` asks Simlock for one phone at a time per platform, for the workspace that waited longest. Simlock forgets waiting requests when the Mac disconnects, and lets one client wait once per platform.
- **Driving a phone:** Sofa leases it with Simlock's `agent` key, then makes a key for that lease only (a *handover*), with which `agent-device` joins it instead of leasing another. Each loan has its own session, so both platforms work at once. `agent-device` reaches Simlock through a local port, as it refuses plain HTTP to another host. No key leaves `sofa-api`.
- **iPhones are "slim"** unless `full`: without push notifications, universal links, Siri or StoreKit. They're ready in 49 s and settle in 8 s, instead of 70 and 110. A clean Android phone takes 9 s.
- **Taking a phone back:** when its workspace sleeps, fails or is removed; after 5 minutes without a call; after 30 minutes, if another workspace waits for that platform.
- **A workspace that sleeps keeps its place in line,** as its turn wakes it. If it can't wake, the next one gets the phone.
- **When `sofa-api` starts, it returns all phones that were borrowed.** The line stays.
- **`onWorkspaceRevoked` returns phones fast, and a pass of `phone-manager.ts` every 5 seconds makes sure.** It doesn't wait for Kubernetes, as `Reconciler` does. Simlock's requests carry the loan's ID, so that it finds leases whose loan has ended, or was never saved. Simlock can't cancel a phone that's starting: the next workspace's turn comes once that phone is ready and returned.
- **A phone that fails to start is tried once more**, then the loan ends with Simlock's reason.
- **Logs** leave out what the libraries of iOS and Android's debug lines say. A crash on an iPhone is one line with its signal, as its report stays on the Mac.
- **Android's "isn't responding" message:** on this Mac, it can cover an app that loads for the first time. `phone-driver.ts` answers "Wait" when it's about the system, not about the app, and looks again.

### 5. Builds

- **Source:** the files that Git tracks or would add in the workspace's repo, uncommitted work included, with their modification times. 200 MB at most, compressed.
- **Partial rebuilds:** the Mac keeps a folder per workspace and repo. `sofa-mac` only writes files whose content changed, with the current time, and deletes those that are gone. With their own time, a file that the agent changed during a build would look older than what that build made. Files that Git ignores, such as `Pods` and `DerivedData`, stay. Paths and links that lead out of the folder are refused.
- **The command** runs with `bash` in `folder`, in a Git repo without commits, as build scripts ask Git for its root. It gets `SOFA_BUILD_CPU` and `SOFA_BUILD_PLATFORM`.
- **A workspace waits for 4 builds of its own at most,** as `sofa-api` keeps the source of each until the Mac has it.
- **A workspace whose own build was cancelled as it stopped** only gets the message once it runs again, or it could never sleep.
- **A Mac that doesn't come back** within 15 minutes has lost the build that it ran.
- **Low priority** (`taskpolicy -b`), so that phones stay usable. At normal priority, an Android phone failed to start next to a build.
- **A workspace stays awake while the Mac runs its build,** although its agent is idle, or a build of more than 30 minutes would cancel itself. The limit of 60 minutes also limits this. One in line doesn't keep it awake.
- **It ends** after 60 minutes, or when its workspace stops, unless it has a label. However it ends, `sofa-mac` kills every process with the build's ID in its environment, which finds Gradle's daemon too.
- **The output** is the newest match of the glob, moved to a folder of the build's own. A labelled build expires after 30 days without use, another with its workspace. One that's missing from the disk expires when an install fails to find it.

### 6. The Mac and klabs

- **`scripts/mac/install.sh`** installs `sofa-mac` (compiled with Bun, like the CLI), Simlock, `agent-device`, `mise` and CocoaPods, and starts `sofa-mac` and Simlock's worker as LaunchAgents of `nate`, who logs in automatically.
- **`images/simlock`** runs Simlock's gateway in the foreground, with a small volume for its keys and leases. Only `sofa-api` and `sofa-gateway` reach it. `sofa-gateway` serves its `/v1/uplink` at `:8443`, for the Mac.
- **Versions** of Simlock and `agent-device` come from one file for the images and the Mac, as they must match.

### 7. When something is down

| Down | An agent sees |
| --- | --- |
| The Mac | "No Mac is connected". It keeps its place in line. One alert after 10 minutes, only if someone waits |
| Simlock's gateway | It keeps its place. A borrowed phone doesn't answer until it's back |
| `sofa-api`, once it's back | Its phone was returned, and it borrows another. A running build went on. One whose source the Mac didn't get has failed, with a message to ask again |

## Key Decisions & Assumed Defaults

**Decisions:**

- **MCP tools, defined in Metorial:** a project's agents get phones as they get GitHub or Linear. No setting, command or key of Sofa's own.
- **Calls are answered in `sofa-api`**, not by Metorial's copy of the provider: Metorial can't reach the cluster, and pictures of my apps stay home.
- **A few tools of our own over `agent-device`'s full set**, which has dozens: each one takes room in every prompt.
- **Simlock over our own code for phones:** it starts, cleans and tunnels them, and passed a test on this Mac. It's 5 months old and mostly one person's work, so only `phone-driver.ts` knows it.
- **The Mac calls out**, for phones and builds: the cluster needs no route to my home. It reaches Sofa as my laptop does, so code that runs on it could too. I accept that.
- **Finished builds stay on the Mac**, not in object storage: the same Mac makes and installs them, in 5 to 8 s. A second Mac would build its own.
- **A restart of `sofa-api` returns borrowed phones**: `agent-device` can't resume a session whose details were lost, and a new phone takes under a minute.

**Assumed defaults** *(overrule during review)*:

- 5 minutes unused, 30 minutes while others wait, 60 minutes for a build, 30 days on the shelf.
- Two pull requests, each useful alone: phones, with builds made by hand on the Mac, then builds.
- No choice of model: an iPhone 17 and Simlock's default Android phone.

## Acceptance Criteria (Test Gate)

**Tools**

- [ ] Adding `sofa-phones` to a project's endpoint in Metorial gives its agents the tools, without a change in Sofa. Removing it, or filtering one tool out, takes them away, and a call to it then fails.
- [ ] Metorial's trace of a session shows none of these calls, also for the first one after `sofa-api` restarts, and when Metorial prefixes the tools' names.
- [ ] An agent that starts a long build and ends its turn goes on by itself when the build ends.

**Phones**

- [ ] With only these tools, an agent borrows an iPhone, installs a build, opens it, reads the screen, types, taps and sees the result. The same on Android, and on both at once.
- [ ] An Expo app on the phone loads its code from the workspace, reaches its backend there, and shows an edit without a new build.
- [ ] Two workspaces ask for an iPhone: the second is told its place, then gets a clean phone once the first returns it. Its place survives a restart of `sofa-api`, of Simlock's gateway and of the Mac.
- [ ] Sleeping, killing or removing a workspace frees its phone within a minute, or as soon as it's ready if it was still starting.
- [ ] A phone unused for 5 minutes comes back, with an Expo app still connected.

**Builds**

- [ ] An agent builds an app from uncommitted code. After a one-line change, the next build only compiles what the change affects.
- [ ] Two workspaces ask for one label: it's built once and both get it, also if the first is removed meanwhile. A third gets it at once.
- [ ] An Android phone can be borrowed during a build.
- [ ] No process of a build is left once it succeeds, fails or is cancelled, Gradle's daemon included.
- [ ] `sofa-api` or the Mac restarts during a build: it ends as `succeeded` or `failed`, and nobody waits forever.
- [ ] An agent in a workspace builds Watch Club's app and uses it on both phones.

**The Mac**

- [ ] After a restart, both programs reconnect without anyone touching it.

**High-risk areas (human diff check required):** migrations, network policy for tunnels to pods, deleting folders on the Mac.
