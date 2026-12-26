# Let each project set its own CPU, memory and disk

**Status:** Approved  
**Date:** 2026-12-26  
**Ticket:** [INF-81](https://linear.app/kotor/issue/INF-81/let-each-project-set-its-own-cpu-memory-and-disk)

## Goal & Outcome

A project says how much CPU, memory and disk each of its workspaces gets, in the same terms as a Kubernetes pod. The `small` and `large` sizes go away, and so does the limit of 4 large workspaces at once: Kubernetes alone decides whether a workspace fits on the server, from what it requests.

The pause of all of Sofa goes away too, and `sofa settings` with it. A project can still be paused.

```yaml
name: watch_club
resources:
  requests:       # reserved for each workspace, services included
    cpu: 250m
    memory: 3Gi
  limits:
    memory: 8Gi   # above this, it is killed
    # cpu: 4      # optional: above this, it is slowed down
  storage: 25Gi   # disk, a hard limit
```

## Scope & Non-Goals

- **In scope:** the project's format, API, database and CLI; pods and volumes built from these values; removing the sizes, `maxLargeWorkspaces`, the global pause and all of `Settings`, which has nothing else; saying why a workspace did not fit; removing Sofa's own time limit on prepares.
- **Out of scope:**
  - Adding servers when the cluster is full. That comes later.
  - Any limit of Sofa's own on total CPU, memory or disk. `maxWorkspaces` and the pauses of projects and schedules stay as they are.
  - Changing the disk of a workspace that exists. The storage class sets the quota once and has `allowVolumeExpansion: false`.
  - Different values per service, workspace, job or prepare.
- **To revise before they are built:**
  - [INF-72](2026-12-25-inf-72-project-desk.md) gives desks the `small` size, runs the setup command only for `small` projects, and checks the global pause.
  - [INF-79](2026-12-26-inf-79-phones-from-a-mac.md) keeps the CPU of the last connected Mac in `Settings`.

## Architecture & Boundaries

```mermaid
flowchart LR
  YAML["Project YAML<br/>resources"] --> Contract["packages/contract<br/>checks quantities,<br/>request ≤ limit"]
  Contract --> Store["project-store.ts<br/>Project columns"]
  Store --> Slots["fillSlots<br/>project pause, maxWorkspaces,<br/>one prepare at a time"]
  Slots --> Manifests["workspace-manifests.ts<br/>pod resources, volume size"]
  Manifests --> K8s{"Kubernetes scheduler<br/>do the requests fit?"}
  K8s -->|yes| Run["Pod runs"]
  K8s -->|"no, for 5 minutes"| Fail["Reconciler: failed,<br/>with the scheduler's reason"]
```

| Module | Change |
|---|---|
| `packages/contract` | Owns the format of quantities and compares them. No other module parses one |
| `apps/api/src/workspace-manifests.ts` | Copies the project's values into the pod's `spec.resources` and the volume claim, for workspaces and prepares. `buildPvc` takes the project too. `WorkspaceRuntime.volumeSizes`, `SOFA_SMALL_PVC_SIZE`, `SOFA_LARGE_PVC_SIZE` and the label `sofa.k-labs.io/size` go away; klabs uses none of them |
| `workspace-store.ts`, `prepare-store.ts` | `fillSlots` and `takePrepareSlot` lose the large limit and the global pause, and keep everything else: order, project pauses, `maxWorkspaces`, one prepare at a time |
| `settings-store.ts`, `refusal.ts`, `private-app.ts`, `workspace-manager.ts` | `settings-store.ts`, `updateSettings`, `GET` and `PATCH /v1/settings` and the refusal `SOFA_PAUSED` go away. `findPause` only takes the project, and its callers in `workspace-store.ts` and `prepare-store.ts` stop reading `Settings`. `database.test.ts` needs another table for its timeouts |
| `k8s.ts`, `reconciler.ts`, `prepare-outcome.ts` | `k8s.ts` reads the pod's conditions and only exposes `PodStatus.unschedulableMessage: string \| null`: the scheduler's message while the pod is `Pending` with `PodScheduled=False` and the reason `Unschedulable`. `reconciler.ts` uses it when a start times out. `judgePrepare` loses `PREPARE_TIMEOUT_MS`, and keeps its limit for a missing pod |
| `apps/cli` | New columns and template. `settings.ts`, `sofa settings` and `statusCache.patch` go away. `sofa pause` and `sofa resume` require a project |

## Data Model & Interfaces

**Contract** (`packages/contract/src/project.ts`), in `ProjectConfigSchema`, `ProjectSchema` and `ProjectSummarySchema` instead of `size`:

```ts
resources: {
  requests: {cpu: string; memory: string};
  limits: {cpu: string | null; memory: string}; // cpu defaults to null: no limit
  storage: string;
};
```

- **CPU:** whole millicores (`250m`), or cores with at most 3 decimals (`4`, `0.5`). YAML reads `cpu: 4` as a number, so numbers are accepted too and stored as text.
- **Memory and storage:** a whole number with `Mi`, `Gi` or `Ti`. Other Kubernetes notations are refused, as they invite mistakes: `400m` of memory is 0.4 bytes.
- All must be above 0, and a request at most its limit: otherwise the error is on the request, such as `resources.requests.memory`. Quantities are compared as whole millicores and bytes, never as decimals.
- Everything is required except `limits.cpu`, which `sofa project export` leaves out when null. Old YAML with `size` is refused, as any unknown field is.

`WorkspaceSchema` loses `size`: its project has the values. `SettingsSchema` and `UpdateSettingsRequestSchema` go away, and `StatusResponseSchema` loses `paused` and `maxLargeWorkspaces`.

**Database** (`contract.prisma`):

```mermaid
erDiagram
  Project {
    string cpuRequest "new"
    string memoryRequest "new"
    string cpuLimit "new, null: no limit"
    string memoryLimit "new"
    string storage "new"
    enum size "removed, with ProjectSize"
  }
  Settings {
    table all "removed"
  }
```

Two migrations, as Prisma can only fill columns from ones that the same migration keeps. The first adds the columns, fills them from `size` without changing `updatedAt`, and makes all but `cpuLimit` required. The second drops `size` and the `Settings` table. klabs applies both in one transaction, while the API is stopped. Existing projects keep today's values:

| Old size | CPU request | Memory request | Memory limit | Storage |
|---|---|---|---|---|
| `small` | `100m` | `128Mi` | `1Gi` | `5Gi` |
| `large` | `250m` | `256Mi` | `8Gi` | `25Gi` |

**CLI:** `sofa projects` replaces `SIZE` with three columns, where `-` means no limit:

```
NAME   CPU     MEMORY     DISK  REPOS  SERVICES  PREVIEWS  PAUSED  PREPARED
smoke  100m/-  128Mi/1Gi  5Gi   0      0         0         no      -
```

`sofa project new` starts from the `small` values above, with a comment on each. `sofa pause` and `sofa resume` without a project are refused, like other commands that miss a name. `sofa status` no longer shows settings.

**Versions:** responses lose fields that older CLIs require, so the CLI and `MIN_CLI_VERSION` both go to `0.3.0`. Older CLIs get the existing "upgrade required" error. The gateway sends the `MIN_CLI_VERSION` it was built with, so klabs must update its image before the API's, or `sofa attach` fails in between. The new gateway works with the old API.

## Key Decisions & Assumed Defaults

**Decisions:**
- **Kubernetes decides what fits**, with no memory budget in Sofa: node auto-scaling will build on the same requests. The cost is that only realistic requests protect the server. With today's 256 MB requests, far more than 4 workspaces of 8 GB would fit, and could together use more memory than the server has. Workspaces have the lowest priority, so they should be stopped before other apps.
- **A prepare waits for room as long as it takes.** Sofa's limit of 31 minutes goes away. Kubernetes still stops a prepare after 30 minutes, which only count once its pod is on a server, so a setup command that hangs still ends. The cost is that prepares run one at a time: one that never fits holds up all the others, without an error or an alert, until its project is edited, which ends it as today. New workspaces are not held up.
- **No global pause:** to stop everything, pause each project. If Sofa was paused when this is deployed, its queued work starts.

**Assumed defaults** *(overrule during review)*:
- **A workspace that does not fit fails after 5 minutes**, as any that does not start does today. Only the message changes: `Not scheduled within 5 minutes: 0/3 nodes are available: 1 Insufficient memory…`, short as the inbox cuts it at 120 characters. It does not go back to the queue: `sofa retry` starts it again.
- **When a change applies:** CPU and memory, the next time a workspace starts or wakes. Disk, for new workspaces and prepares.
- **Lowering `resources.storage` below the size of the prepared copy** makes new workspaces and nightly prepares fail with a full disk, as going from `large` to `small` does today. `sofa prepare <project> --fresh` fixes it, if the project fits. A workspace that failed this way keeps its small disk, so it must be removed and created again.

## Acceptance Criteria (Test Gate)

- [ ] **Format:** the YAML above is valid, exports and reads back the same, and `cpu: 4` works unquoted. So does the template of `sofa project new`. A missing required field, `size`, `400m` of memory, `0`, `8GB`, and a request above its limit (`1Gi` against `512Mi`, `2` against `1500m`) are each refused with the field's name. Equal values pass: `0.14` against `140m`, `1Gi` against `1024Mi`.
- [ ] **Manifests:** the pods of a workspace, a job and a prepare have exactly the project's requests and limits, with no `limits.cpu` when it is null. Their volume claims have its `resources.storage`.
- [ ] **Migration:** on Postgres 18, a `small` and a `large` project get the values of the table and keep their `updatedAt`, `size` and the `Settings` table are gone, and `prisma db verify` passes.
- [ ] **Slots:** 5 workspaces with a limit of `8Gi` start at once, and a prepare starts next to them. `maxWorkspaces`, the pause of a project, the order and one prepare at a time work as before.
- [ ] **Does not fit:** a workspace whose pod stays unscheduled for 5 minutes is `failed`, with the scheduler's message in its reason, and its pod is deleted. A pod that was scheduled but is slow keeps today's message.
- [ ] **Prepares:** one whose pod stays unscheduled for over 31 minutes still waits, then succeeds once it is scheduled. Editing its project ends it, and the next prepare starts. One that Kubernetes stops with `DeadlineExceeded` still fails with today's message, and keeps the previous copy.
- [ ] **Changes:** after an edit of all the values, a workspace that wakes gets the new CPU and memory, and keeps its volume as it is.
- [ ] **CLI:** `sofa projects` shows the new columns, `sofa settings` is an unknown command, `sofa pause` and `sofa pause ""` are refused without a request, `sofa pause smoke` still works, and CLI `0.2.0` gets the upgrade error.
- [ ] **Docs and scripts:** `docs/spec.md`, `AGENTS.md` and `scripts/smoke-test.sh` no longer mention sizes, the limit of 4, the global pause or `Settings`.
- [ ] **On klabs:** `smoke` starts with its migrated values, and `sofa attach` works. A test project that requests `1Ti` of memory fails after 5 minutes with a clear reason.

**High-risk areas (human diff check required):** the migrations, which drop columns; the new minimum CLI version, which the gateway also depends on.
