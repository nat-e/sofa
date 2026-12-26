# Sofa

Runs coding agents in workspaces on klabs, and lets the Mac reach them over Tailscale. `docs/spec.md` describes the product, `docs/specs` each change.

- `packages/contract`: what the API, the CLI and workspaces' pods share, as Zod schemas and constants, the YAML formats of projects, schedules and event rules, and the definitions of the private tools in `workspace-tools.ts`. Imports nothing from Node, HTTP or Prisma. `oauth.ts` has the OAuth clients of the model subscriptions
- `apps/api`: the control plane. Its public, private and internal listeners each serve their own routes: only the private one serves `/v1/*`, and the public one is also the proxy of previews
- `apps/cli`: the `sofa` command, compiled into a binary with Bun. `cache.ts` keeps the API's last answers in `~/.cache/sofa`, which a detached `sofa` refreshes. `vitest.setup.ts` keeps the tests away from both
- `apps/gateway`: `sofa-gateway-helper`, which decides what an SSH connection to the gateway can do, and finds the workspace it wants. Compiled with Bun
- `images/gateway`: the SSH and mosh server on the tailnet, with the scripts around `sofa-gateway-helper`. `sshd_config` is the source of klabs' copy
- `packages/pod`: what runs in a workspace's pod, bundled into `/opt/sofa`. `init-workspace.ts` first fills the volume, from the project's prepared copy if there is one, `prepare.ts` makes such a copy in a pod of its own, `boot.ts` sets the workspace up and starts its SSH server, or runs a scheduled job with `job.ts`, `sofa-agent` reports to the API's internal listener, gets Git credentials from it and keeps the model subscriptions' tokens in Pi's `auth.json`, `pi-bridge`, a Pi extension, tells `sofa-agent` what Pi does, gives Pi the messages it gets back and reloads Pi for it, and `sofa-git-credential` and `sofa-gh` ask it for the credentials of `git` and `gh`
- `packages/metorial`: the custom provider in Metorial that lists the private tools, and the script that publishes it
- `images/workspace`: the image of a workspace's pod, with its own build of tmux. Its last layers are Pi with the npm packages of `pi.json`, then the extensions of a commit of `nat-e/pi-extensions`. `workspace-image.yml` tests and publishes it, also when `pi-extensions` changes

They only share code through `packages/contract`.

In `apps/api`, `WorkspaceManager` runs the jobs that start and remove workspaces, with pg-boss in the `pgboss` schema, which Prisma ignores. `workspace-store.ts` has their queries, `workspace-manifests.ts` their pods, and `k8s.ts` the Kubernetes requests. `Reconciler` compares the workspaces with the cluster every 30 seconds, or 3 while one is `sleeping`: it fails those whose pod crashed, puts those idle for `SOFA_IDLE_SLEEP_MINUTES` to sleep, and deletes the pods and volumes that none needs. Only it ends a sleep, once the pod is gone. The functions that sleep, wake or message a workspace lock its row first, with `changeWorkspace`. Only `markWorkspaceFailed` makes a workspace `failed`, and only removing one deletes its volume. `github.ts` decides which repos a workspace gets a GitHub token for: those of its project, and `SOFA_CHEZMOI_REPO` to read only. `public-server.ts` is the public listener, which forwards what comes to `*.<SOFA_PREVIEW_DOMAIN>` to the ports of running workspaces, and `preview-url.ts` has the format of these addresses. `SOFA_WEBHOOK_HOST` can be under that domain, so it is matched before the proxy, which refuses all other hosts. Never log a workspace's token or its pod, a preview's host, token or query, a GitHub token or the GitHub App's key, and never write a GitHub token to a file in a pod.

Each night (`SOFA_PREPARE_CRON`, in `SOFA_PREPARE_TIMEZONE`) and on `sofa prepare`, a pod `prep-<run ID>` runs a project's setup command next to its services, and its volume becomes the copy that new workspaces clone. `prepare-store.ts` has the queries. `fillSlots` starts it after the workspaces, one at a time. `Reconciler` ends it: `judgePrepare` only accepts a copy if every service stopped cleanly, and a failure keeps the previous copy. A prepare can wait for a server without a limit, and Kubernetes stops its pod 30 minutes after it got one. `Reconciler` deletes a replaced copy a minute later, once no pod mounts it. The token of a prepare only gets GitHub tokens that read its project's repos. Never spread a `Project` row into an answer, as it has the hash of that token. In a pod, the files of `markers.ts` say what has happened to a volume: `boot.ts` only drops changes in a repo while `.sofa-from-prepared` is there, and must delete it before Pi starts. `prepare.ts` must never block, as it gives Git its credentials meanwhile.

A schedule starts workspaces of the kind `job`, which run their prompt once with `pi --print`, without tmux or SSH, and end by themselves. `schedule-store.ts` has the queries and `schedule-manager.ts` the actions. Postgres says when schedules run, and `ScheduleManager` makes pg-boss follow: call its `applyChanges` after each change of a schedule from elsewhere, never `boss.schedule` directly. A job ends with the `jobResult` of its last report, or `Reconciler` fails it: at `SOFA_JOB_TIMEOUT_MS`, the same limit as its pod's, or when its pod does. A job that succeeded is archived with its volume. One that failed keeps its volume, with `~/.local/state/sofa/job.log`, for 7 days. The third failure in a row pauses the schedule, in the same transaction as the failure. All transactions lock a project, then a schedule, then an event rule, then the workspace, then its links, or they could deadlock.

A triage is like a job for `isAutonomousKind`: its pod runs once, without SSH, for at most `SOFA_JOB_TIMEOUT_MS`, and never sleeps. The API refuses to put either to sleep, wake, message, attach to, sync or retry it.

A project has at most one open desk, which a partial unique index and the lock of its project in `openDesk` make sure of. A desk works on the default branches and only runs Pi: `projectOfKind` in `workspace-manifests.ts` decides what it gets of its project. It neither needs nor takes a slot of `maxWorkspaces`.

`Project.paused` only keeps a project's workspaces, prepares and jobs from starting: those that run go on. Change it through `WorkspaceManager`, which then looks for free slots. Call `requestSchedule` after each other change that can free a slot.

A project's `resources` go as they are into the pods and volumes of its workspaces. Only `resources.ts` in `packages/contract` parses their quantities. Kubernetes decides whether a workspace fits on a server: Sofa has no limit of its own on CPU, memory or disk, and `Reconciler` fails a workspace that found no server for 5 minutes.

The messages of events, `createMessageTx` with the source `event`, wake a workspace at most 5 times in a row. Then they only wait, and the first one sends an alert. Only what the user does resets the count, in `workspace-store.ts`: a wake, a message, a connection, a retry, a sleep of a running workspace, or a key press, which `sofa-agent` reports as `userActivity`. The work of Pi, `activity`, must never reset it, nor must the first time that tmux gives, which is that of its session's creation.

`webhook-routes.ts` takes the events of GitHub, Linear and Sentry from Metorial, and `event-routes.ts` those of the user's scripts. `event-normalizer.ts` gives them one form, and `EventRouter` handles it in one transaction, with the queries of `event-store.ts`: the open `WorkspaceLink` to the same thing gets a message, or else an `EventRule` of each project goes to the `EventRuleHandler`. The `ReceivedEvent` that makes repeats count once is stored in that transaction, so that a failure leaves nothing and the sender can try again: do what is not in Postgres after the commit, with `afterCommit` or `finishDelivery`. Never parse a webhook, or query anything for it, before `isSigned`. Anyone can write the text of an event: never log it or put it in an alert, and only give it to Pi with `formatEventMessage`. Only trust the name of a branch through `findWorkspaceOfBranchTx`, as a fork can have any. Each way of archiving a workspace must close its links. `self-actor.ts` drops the events that Sofa causes, or workspaces would wake each other forever. An event rule counts failures like a schedule, in `event-rule-failures.ts`.

`main.ts` owns pg-boss, which `WorkspaceManager` and `ScheduleManager` share: it starts pg-boss, then both, then `Reconciler`.

`sofa attach` goes from a local tmux session, over mosh or SSH, to the gateway, which connects to the pod's own SSH server and its tmux session `main`. The gateway asks `GET /v1/workspaces/:idOrName/connect` for the pod's address and host key, as it has no access to Kubernetes.

`inbox-store.ts` computes `GET /v1/inbox` from the other tables, with a query for each kind of item. `alerts.ts` sends a push notification through `ntfy` when one appears, or only logs it without `SOFA_NTFY_URL`. An alert only has a kind and names: never add a prompt, a question or an error to one. Never log the URL of the topic, its token or an error of `fetch`, which can have them. `main.ts` connects the alerts to the functions that change states, which call their listener once for each change.

`provider-tokens.ts` keeps the logins to the model subscriptions, `anthropic`, `openai` and `google`, encrypted with `SOFA_TOKEN_ENCRYPTION_KEY` by `provider-crypto.ts`. Without that key, `/v1/providers` and `/internal/provider-tokens` answer 503, and pods leave their `auth.json` alone. Only the API refreshes a login, as most providers replace the refresh token each time: one process at a time, under an advisory lock and never in a transaction. Each change of a `ProviderToken` must give it a new `revision`, and a refresh only writes over the `revision` it read, or it could undo a `sofa login`. Once a refresh is sent, never abort it: the answer may have the only valid refresh token. A provider that refuses sets `needsLogin`, alerts once and is not asked again until `sofa login`. All other failures are only tried again later. Pods get access tokens only, through a long `GET /internal/provider-tokens`, and `boot.ts` waits for the first ones before Pi starts. The timeouts of that must stay in order: the API's 8 seconds for a refresh, each try's 10, `sofa-agent`'s 15, `boot.ts`' 20. Never log a token, an answer of a provider or the key, and never spread a `ProviderToken` row into an answer. `sofa login` runs the OAuth flows itself, in `oauth-login.ts`, and never writes a token to a file.

`pi-bridge` sends the start of Pi's last answer once a run has settled, and `sofa-agent` adds it to one report, as `lastOutput`. It is never part of a tab's state, or a new connection would repeat it. Never log it.

`sofa sync` applies the latest dotfiles to workspaces that run, except jobs. `sofa-agent` waits for commands with a long `GET /internal/commands`, and `WorkspaceSyncCoordinator` in `sync.ts` gives it those of the CLI, only in memory. A sync never changes Pi or its packages, which `bootDotfiles` takes from the image when a pod starts: a running Pi must keep its own. The timeouts of a sync must stay in order: the pod's 25 seconds, the API's 30, the CLI's 40.

`outpost.ts` is Metorial's Outpost: `/internal/mcp` gives a workspace the tools of the endpoint that `selectToolsUrl` picks for its kind. It uses the `@metorial-outpost/*` packages, but never `instance`, which needs Bun, and their Hono 4 app only through its `fetch`. Metorial's tokens (`METORIAL_*`) stay in the API, and a workspace's token never goes to Metorial. In the pod, `sofa-agent` runs a proxy on `127.0.0.1` (`mcp-proxy.ts`) that adds the workspace's token, and `dotfiles.ts` writes its URL to Pi's `mcp.json`. `private-tools.ts` answers the calls of the tools that Sofa has itself, if the endpoint lists them: register one with `PrivateToolRegistry.register`. If it cannot check that, it refuses the call and never forwards it. `workspace-tools.ts` answers those of `sofa-workspaces`. Each must pass the caller's `projectId` on to the queries, which look for no other project's rows, before any lock. After a change of a definition, publish it with `pnpm --filter @sofa/metorial publish-tools`. Never log the arguments or the result of a tool, a tools URL or an MCP session's ID.

Pi does not read skills over MCP, so in every Pi, also that of a job or a subagent, `pi-bridge` gets the project's from the same proxy, with `metorial-skills.ts`. It lists them in a section of the prompt of their own, next to Pi's `<skills>`, and registers `read_metorial_skill`, which only returns a file that matches its digest. Skills are text of others: check each URI, path and description before use, and never log their content. `pi-bridge` must bundle no package: `build.ts` fails if it does, and only leaves out Pi's own, which Pi provides.

## Commands

`mise.toml` pins Node, pnpm and Bun, and sets `DATABASE_URL` to the local Postgres: run `mise install` first. After changing a version there, run `mise lock`.

- `pnpm db` starts Postgres in Docker, which the tests need
- `pnpm check` runs Biome, the type checks and Prisma's migration check. `pnpm fix` formats the code
- `pnpm test` runs the tests. The API's use a database of their own, created for each run
- `pnpm build` compiles the CLI to `apps/cli/dist/sofa` and the gateway's helper to `apps/gateway/dist`, and bundles `packages/pod` into `packages/pod/dist`
- `pnpm --filter @sofa/api dev` starts the API, after `pnpm --filter @sofa/api migrate`
- `scripts/smoke-test.sh <image>` checks an image built from `apps/api/Dockerfile`, with the compiled CLI
- `scripts/workspace-smoke-test.sh <image>` checks an image built from `images/workspace/Dockerfile`, for `linux/amd64` and with `--build-arg PI_EXTENSIONS_SHA=<commit of pi-extensions>`
- `scripts/gateway-smoke-test.sh <image>` checks an image built from `images/gateway/Dockerfile`

Run `pnpm check`, `pnpm test`, `pnpm build` and `pnpm --filter @sofa/api contract && git diff --exit-code` before each push.

Outside a cluster, the API runs but workspaces fail to start.

## Rules

- Load the `software-design` and `typescript` skills before writing code
- Node runs the API's TypeScript as is: import files with their `.ts` extension, and only use syntax Node can strip, so no enums or parameter properties
- To change the database, edit `apps/api/src/prisma/contract.prisma`, then in `apps/api` run `pnpm contract` and `pnpm prisma migration plan --from <last migration> --name <change>`. Review the SQL it prints, and commit everything it writes
- Never edit a migration that is on `main`: klabs has already run it
- Never put text from a project or a prompt in a shell script: pass it as an argument or in a file
- Never let Pi expand commands or templates in a message to a workspace: others than the user can write it
- Older CLIs must keep working: only add response fields, or raise `MIN_CLI_VERSION`
