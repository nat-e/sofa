# Update Pi, its extensions and my dotfiles quickly

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-64](https://linear.app/kotor/issue/INF-64/update-pi-its-extensions-and-my-dotfiles-quickly)

## Goal & Outcome

Pushing a change to `nat-e/pi-extensions` or bumping Pi / npm extension versions in `images/workspace/pi.json` rebuilds only the final cached Pi layers of `ghcr.io/nat-e/sofa-workspace:main`, and every new or woken workspace pulls only that changed layer automatically with zero `klabs` PRs or control-plane restarts. For running workspaces, `sofa sync [workspace|--all]` pulls fresh dotfiles from private `nat-e/dotfiles`, reloads tmux, and triggers `/reload` across every Pi tab without touching Pi or its extensions, without K8s `pods/exec` RBAC, and without opening new gateway SSH commands.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Workspace image Pi layers (`images/workspace/pi.json`, `images/workspace/Dockerfile`):** explicit pinned version manifest (`piVersion`, pinned `npmPackages` including `@gotgenes/pi-anthropic-auth@<ver>`) driving two final cached layers—Layer N-1 installs `@earendil-works/pi-coding-agent` + pre-installed npm Pi packages into `/opt/pi/npm`, and Layer N (the very last layer) fetches `nat-e/pi-extensions` at `ARG PI_EXTENSIONS_SHA` into `/opt/pi/pi-extensions` (stripping `docs/`, `evals/`, `tests/`) and emits `/opt/pi/packages.json`.
  - **Dedicated workspace-image workflow (`.github/workflows/workspace-image.yml`):** moves all `sofa-workspace` build/smoke-test/publish jobs out of `ci.yml` into `workspace-image.yml` (avoiding races), triggered on `pull_request` (smoke-tested with `cache-to` and `push` disabled), `push` to `main`, and `workflow_dispatch` (accepting `pi_extensions_sha`).
  - **Shared contract (`packages/contract`):** strictly additive schemas (`WorkspaceSyncResponseSchema`, `PodCommandSchema`, `PodCommandResultSchema`); `MIN_CLI_VERSION` stays `"0.2.0"`.
  - **Control plane (`apps/api`):**
    - `WorkspaceSyncCoordinator` (`apps/api/src/sync.ts`): in-memory singleflight sync coordinator (zero DB tables/migrations), `POST /v1/workspaces/:idOrName/sync` on `:8081`, outbound long-poll `GET /internal/commands` (`quietPaths: ['/internal/commands']`) + `POST /internal/commands/:id/result` on `:8082`, revocation wiring (`remove`, `fail`, INF-65 `sleep`), and permanent-close `SIGTERM` shutdown unblocking.
    - `buildPod()` (`apps/api/src/workspace-manifests.ts`): set `imagePullPolicy: "Always"` on `init-workspace` and `workspace` containers only (leaving project service containers on K8s defaults).
    - `apps/api/src/github.ts`: allow an implicit **fallback** strictly read-only (`contents: read`, `metadata: read`, distinct cache key `chezmoi-read`) GitHub token for `SOFA_CHEZMOI_REPO` only when `request.path` explicitly names it and it is not already in `Project.repos[]` (checked against `HARD_DENIED_REPOS ∪ SOFA_GITHUB_DENIED_REPOS`).
  - **Pod runtime (`packages/pod`):** separate `bootDotfiles()` (which also wires the baked Pi packages) and `syncDotfiles()` functions in `dotfiles.ts` (no `mode` flag; `syncDotfiles()` structurally cannot mutate `packages` or `/opt/pi/npm`, uses `fetch --depth=1` + `reset --hard FETCH_HEAD` + `chezmoi apply`), `sofa-agent` long-poll loop (started only after `ready`) + `/tmp/sofa-agent.sock` `{ type: "reload" }` broadcast, and `pi-bridge` `/sofa-reload` command (`ctx.reload()`) with busy/prompt/compaction/subagent deferral and flushed ack.
  - **CLI (`apps/cli`):** `sofa sync [workspace] [--all] [--json]` (with `fzf` picker when omitted, per-request `timeoutMs` in `api.ts`, and explicit partial-failure handling for `--all`).
- **In scope (`nat-e/pi-extensions`):**
  - `.github/workflows/ci.yml`: add a post-`check` job gated on `if: github.event_name == 'push' && github.ref == 'refs/heads/main'` with `permissions: {}` calling **`workflow_dispatch`** on `nat-e/sofa`'s `workspace-image.yml` (`inputs: { pi_extensions_sha }`) using fine-grained PAT `SOFA_DISPATCH_TOKEN` (requiring **only `Actions: Read and write`**, zero `Contents: write` repo push access!).
- **In scope (`nat-e/klabs`):**
  - `k8s/components/sofa/deployment_api.yaml`: point `SOFA_WORKSPACE_IMAGE` at `ghcr.io/nat-e/sofa-workspace:main` (with no `# renovate:` annotation) and set `SOFA_CHEZMOI_REPO=https://github.com/nat-e/dotfiles.git`.
  - `renovate.json`: exclude `ghcr.io/nat-e/sofa-workspace`.
- **In scope (`chezmoi`):**
  - `.chezmoiignore`: add a `{{ if env "SOFA_WORKSPACE" }}` block ignoring `.docker/**` (prevents `dot_docker/modify_private_config.json` crashing on missing `jq`), `Pictures/**`, `.config/mpv/**`, `.config/btop/**`, `.config/bat/**`, `.config/fsh/**`, `.config/tmux/plugins/tmux-resurrect/**`, and `.config/tmux/plugins/tmux-continuum/**` (avoiding external downloads and slow timeouts on pod boot/sync).
  - `dot_pi/agent/modify_settings.json.tmpl` & `modify_subagents.json.tmpl` (adding `import os`): skip mutating `settings["packages"]` and `subagents["excludedExtensionPackages"]` when `SOFA_WORKSPACE` is set, so `bootDotfiles()` owns both cleanly at boot and `sofa sync` never changes them.
  - `dot_pi/agent/extensions/agent-status.ts`: return early when `process.env.SOFA_WORKSPACE` is set.
- **Out of scope:**
  - Automated PRs bumping `images/workspace/pi.json` on upstream Pi releases.
  - Changing Pi or its extensions inside an already-running workspace (sleep/wake or a new workspace picks up image updates).
  - Phase 2 `Message` delivery (`INF-65`).

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph build ["Fast Image Rebuild (cached above Layer N)"]
    EXT["nat-e/pi-extensions\npush main (CI pass)"] -->|"workflow_dispatch\nActions:write only"| WF["nat-e/sofa\nworkspace-image.yml"]
    PIJSON["images/workspace/pi.json\n(pinned Pi + npm exts)"] --> WF
    WF -->|"Buildx GHA cache\n(rebuilds final 1–2 layers)"| GHCR["ghcr.io/nat-e/sofa-workspace:main\n+ :sha-&lt;sofa&gt;-&lt;ext&gt;"]
  end

  subgraph sync ["Live Dotfile Sync (sofa sync)"]
    CLI["sofa CLI\nsofa sync [ws | --all]"] -->|"POST /v1/workspaces/:id/sync\n(40s CLI / 30s API)"| API["sofa-api (:8081/:8082)\nWorkspaceSyncCoordinator\n(in-memory singleflight)"]
    AGENT["sofa-agent\n(long-poll :8082/internal/commands\n+ syncDotfiles + tmux)"] <-->|"Bearer token\n(outbound only)"| API
    AGENT -->|"git-credential\n(chezmoi-read fallback)"| API
    AGENT -->|"NDJSON reload\n/tmp/sofa-agent.sock"| PI["pi-bridge (per Pi tab)\n/sofa-reload -> ctx.reload()"]
  end

  GHCR -.->|"imagePullPolicy: Always\n(new & woken pods)"| AGENT
```

| Repo / Module | Owns | Must not |
| --- | --- | --- |
| `nat-e/pi-extensions` (`.github/workflows/ci.yml`) | Triggering `workflow_dispatch` on `nat-e/sofa`'s `workspace-image.yml` after `check` passes on `main` (`permissions: {}`) | Dispatch on PRs or failing checks; hold `Contents: write` on `nat-e/sofa` or any access to `klabs` |
| `sofa/images/workspace` + `workspace-image.yml` | `pi.json` manifest, 2-layer Pi + extensions image tail (stripping docs/tests/evals), `/opt/pi/packages.json`, PR & main smoke test, GHCR push | Rebuild base OS/tmux/Node layers on Pi/extension bumps; duplicate jobs in `ci.yml`; embed secrets |
| `sofa/packages/contract` | `WorkspaceSyncResponseSchema`, `PodCommandSchema`, `PodCommandResultSchema` | Break `MIN_CLI_VERSION` (`"0.2.0"`) or import Node/HTTP code |
| `sofa/apps/api` (`sync.ts`, `github.ts`, `workspace-manifests.ts`) | In-memory singleflight sync coordinator (`quietPaths: ['/internal/commands']`), fallback read-only `SOFA_CHEZMOI_REPO` scoping (`chezmoi-read` cache tag), `imagePullPolicy: Always` in `buildPod()` | Use K8s `pods/exec`, add DB tables for transient syncs, or grant implicit write access to `nat-e/dotfiles` |
| `sofa/packages/pod` (`dotfiles.ts`, `boot.ts`, `sofa-agent`, `pi-bridge`) | Separate `bootDotfiles()` (which also wires the baked Pi packages) and `syncDotfiles()` functions, post-ready long-poll loop, tmux probe + reload, safe `ctx.reload()` with subagent/compaction/busy deferral | Modify `settings.json["packages"]` or `/opt/pi/npm` during `sync`; abort active subagents or drop unflushed `reload-ack` |
| `sofa/apps/cli` | `sofa sync [workspace] [--all] [--json]` + `fzf` picker + per-request `timeoutMs` | Talk to `sofa-gateway` SSH or Kubernetes directly |
| `chezmoi` (`.chezmoiignore`, `modify_*.tmpl`, `agent-status.ts`) | Skipping host-only externals/docker/resurrect and preserving baked `packages`/`excludedExtensionPackages` when `SOFA_WORKSPACE=1` | Change Mac behavior when `SOFA_WORKSPACE` is unset |

**Dependency direction:** `apps/api`, `apps/cli`, and `packages/pod` depend only on `packages/contract`. `sofa-gateway` and workspace `sshd` stay completely untouched.

## Data Model & Interfaces

No database schema changes or Prisma migrations. Sync requests are transient, idempotent, and coordinated in memory inside single-replica `sofa-api`.

### 1. Workspace Image Pi Manifest & Final Layers (`images/workspace`)

**`images/workspace/pi.json`** (every npm package pinned to an explicit version for reproducible Layer N-1 rebuilds):
```json
{
  "piVersion": "1.11.0",
  "npmPackages": [
    "npm:@gotgenes/pi-anthropic-auth@<pinned>",
    "npm:@gotgenes/pi-subagents@26.0.2",
    "npm:pi-web-access@0.48.0",
    "npm:pi-tidy@0.13.1",
    "npm:@plannotator/pi-extension@0.29.27",
    "npm:@cortexkit/pi-antigravity-auth@3.2.14"
  ]
}
```

**Final two layers of `images/workspace/Dockerfile`** (strictly after OS packages, custom `tmux`, Node 26, `gh`, `mise`, `chezmoi`, `/etc/gitconfig`, and `/opt/sofa/*`):
1. **Layer N-1 (`COPY images/workspace/pi.json /opt/pi/pi.json`):** installs `@earendil-works/pi-coding-agent@<piVersion>` globally, runs `pi --agent-dir /opt/pi install <spec>` for each entry in `npmPackages`, and cleans `/root/.npm`.
2. **Layer N (`ARG PI_EXTENSIONS_SHA` — very last layer):** validates `PI_EXTENSIONS_SHA` matches `/^[0-9a-f]{40}$/`, downloads `https://github.com/nat-e/pi-extensions/archive/${PI_EXTENSIONS_SHA}.tar.gz` (public repo — unauthenticated fetch guarantees publicity), extracts into `/opt/pi/pi-extensions` removing `docs/`, `evals/`, and `tests/`, discovers every `packages/*/package.json` with a `"pi"` field (installing production `dependencies` with `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund` only if non-empty, then cleaning `/root/.npm`), writes `/opt/pi/packages.json` (`{ piVersion, piExtensionsSha, packages, uiOnlyPackages }`), and marks `/opt/pi` world-readable (`root:root`, `a+rX`).

**`.github/workflows/workspace-image.yml` (`concurrency: { group: workspace-image-${{ github.ref }}, cancel-in-progress: false }`):**
- Moves `sofa-workspace` out of `ci.yml` completely so the two workflows never race.
- Triggers: `pull_request` (filtered to `images/workspace/**`, `packages/pod/**`, `packages/contract/**`, `.github/workflows/workspace-image.yml`, `scripts/workspace-smoke-test.sh` — sets `push: false` and `cache-to: ''`), `push` to `main` (same paths), and `workflow_dispatch` (optional `pi_extensions_sha` input passed via `env:`, validated against `/^[0-9a-f]{40}$/` — zero `${{ ... }}` shell interpolation).
- Resolves `PI_EXTENSIONS_SHA` from validated input or `git ls-remote https://github.com/nat-e/pi-extensions.git refs/heads/main`.
- Runs full `scripts/workspace-smoke-test.sh` plus Pi extension load verification (`pi --version` + `/opt/pi/packages.json` + actual extension import/load check) before pushing `ghcr.io/nat-e/sofa-workspace:main` and `:sha-<sofa-short>-<ext-short>` on `main`/`workflow_dispatch`.

### 2. Shared Contract (`packages/contract`)

Strictly additive (`MIN_CLI_VERSION = "0.2.0"`):

```ts
export const WorkspaceSyncResponseSchema = z.object({
  workspaceId: z.string().uuid(),
  name: WorkspaceNameSchema,
  chezmoi: z.enum(["applied", "skipped"]),
  tmux: z.enum(["reloaded", "skipped", "error"]),
  tmuxError: z.string().nullable(),
  piTabs: z.object({
    reloaded: z.number().int().nonnegative(),
    deferred: z.number().int().nonnegative(),
    timedOut: z.number().int().nonnegative(),
  }),
});
export type WorkspaceSyncResponse = z.infer<typeof WorkspaceSyncResponseSchema>;

export const PodCommandSchema = z.discriminatedUnion("type", [
  z.object({ id: z.string().uuid(), type: z.literal("sync") }),
]);
export type PodCommand = z.infer<typeof PodCommandSchema>;

export const MAX_COMMAND_ERROR_LENGTH = 500;

export const PodCommandResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    chezmoi: z.enum(["applied", "skipped"]),
    tmux: z.enum(["reloaded", "skipped", "error"]),
    tmuxError: z.string().trim().max(MAX_COMMAND_ERROR_LENGTH).nullable(),
    piTabs: z.strictObject({
      reloaded: z.number().int().nonnegative(),
      deferred: z.number().int().nonnegative(),
      timedOut: z.number().int().nonnegative(),
    }),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.string().trim().min(1).max(MAX_COMMAND_ERROR_LENGTH),
  }),
]);
export type PodCommandResult = z.infer<typeof PodCommandResultSchema>;
```

### 3. Control Plane Sync & Private Dotfiles Scoping (`apps/api`)

- **Monotonic timeout budget:** Pod (`chezmoi` `20 s` + `tmux` `3 s` + `reload-ack` `2 s` = `25 s` max) < API (`30 s` `WORKSPACE_SYNC_TIMEOUT`) < CLI (`40 s` per-request `timeoutMs`).
- **Private listener (`:8081`, under `/v1/*`):** `ApiErrorCode` adds `'WORKSPACE_SYNC_TIMEOUT'` and `'WORKSPACE_SYNC_FAILED'`.
  - **`POST /v1/workspaces/:idOrName/sync`:** resolves workspace (`404`), requires `state === 'running'` (`409 WORKSPACE_NOT_RUNNING`), and delegates to singleflight `syncCoordinator.requestSync(workspace.id, workspace.name)`. Waiter-connect grace: `3_000 ms` -> `503 WORKSPACE_UNREACHABLE`; result timeout: `30_000 ms` -> `504 WORKSPACE_SYNC_TIMEOUT`; pod `{ ok: false, error }` -> `502 WORKSPACE_SYNC_FAILED`.
- **Internal listener (`:8082`, Bearer auth `starting | running`, `quietPaths: ['/internal/commands']`):**
  - **`GET /internal/commands`:** if `syncCoordinator` is closed, immediately returns `204` with `Connection: close`. Otherwise delivers pending `PodCommand` (`200`) immediately or holds up to `25_000 ms` (always removing `c.req.raw.signal` abort listener in `finally`; a newer long-poll for the same `workspaceId` resolves any prior waiter with `204`) before returning `204`.
  - **`POST /internal/commands/:id/result`:** validates `PodCommandResultSchema`, verifies `pending.workspaceId === workspace.id` (`404`), settles waiting CLI caller(s), and returns `200 { ok: true }`.
  - **Shutdown & revocation:** `onWorkspaceRevoked(workspaceId)` (called on `remove`, `fail`, and INF-65 `sleep`) unblocks waiters (`204`) and rejects pending syncs (`409`). On `SIGTERM`/`SIGINT`, `main.ts` calls `syncCoordinator.close()` (marking it permanently closed so new syncs get `503` and new long-polls get `204` + `Connection: close`) before closing HTTP servers and waking open waiters.
- **Private `nat-e/dotfiles` read-only fallback (`apps/api/src/github.ts`):**
  - Parses optional `SOFA_CHEZMOI_REPO` at startup with the strict GitHub `<owner>/<repo>` parser; rejects startup if it hits `HARD_DENIED_REPOS ∪ SOFA_GITHUB_DENIED_REPOS` (never `klabs`). If non-GitHub, wrong-owner, or GitHub App is unconfigured, silently skips registering an implicit grant.
  - Inside `POST /internal/git-credential`: checks `Project.repos[]` **first** (so a future explicit `dotfiles` project with `access: branches` still works!). Only as a fallback when `request.path` explicitly names `SOFA_CHEZMOI_REPO`, mints `{ contents: "read", metadata: "read" }` under a distinct cache permission tag `chezmoi-read` (never colliding with normal `read`, never included in omitted-`path` `gh` tokens).
  - **Security boundary note:** Pods clone private `nat-e/dotfiles` with `--depth=1` (no git history); `nat-e/dotfiles` must contain no unencrypted secrets and `key.txt.age` relies on its strong passphrase.
- **Pod image pull policy (`apps/api/src/workspace-manifests.ts`):** `buildPod()` sets `imagePullPolicy: "Always"` on `init-workspace` and `workspace` only (accepting the ~0.5 s registry HEAD check and GHCR reachability trade-off for zero registry-resolution code in `sofa-api`).

### 4. Pod Runtime & `chezmoi` Integration (`packages/pod`, `chezmoi`)

- **Split, mode-flag-free `packages/pod/src/dotfiles.ts`:**
  - `bootDotfiles({ home, repoUrl, bakedPiPath })`: best-effort (60–120 s timeout so transient outages never break pod boot). If `~/.local/share/chezmoi` has a valid commit (`git rev-parse --verify --quiet HEAD`) and its `sofa.repoUrl` (recorded after `chezmoi init`, which can normalize the URL of `origin`) or `remote.origin.url` is `repoUrl`, runs `git fetch --depth=1 origin` + `git reset --hard FETCH_HEAD` + `chezmoi apply --force --exclude=encrypted,scripts`; otherwise runs `chezmoi init --depth=1 --apply --force --exclude=encrypted,scripts -- <repoUrl>`. Always ensures `~/.pi/agent/extensions/sofa-bridge.js -> /opt/sofa/pi-bridge/index.js`.
    Then, **only at boot** (never during `sync`), the private `wireBakedPiRuntime()` symlinks `~/.pi/agent/npm -> /opt/pi/npm`, writes `/opt/pi/packages.json`'s `packages` into `~/.pi/agent/settings.json` preserving all other keys, and writes `excludedExtensionPackages` in `~/.pi/agent/subagents.json` for the `uiOnlyPackages` of `pi.json` (`pi-tidy` and `@plannotator/pi-extension`), which `packages.json` repeats.
  - `syncDotfiles({ home, repoUrl })`: called by `sofa-agent` on `sync` (`20 s` timeout, fails loudly on error, structurally cannot touch `/opt/pi/npm`, `settings.json["packages"]`, or `subagents.json["excludedExtensionPackages"]`). If `repoUrl` is unset returns `{ chezmoi: "skipped" }`; otherwise runs `git fetch --depth=1 origin` + `git reset --hard FETCH_HEAD` + `chezmoi apply --force --exclude=encrypted,scripts` (or `chezmoi init --depth=1 ...` if `HEAD` is absent or `origin` is another repo) and restores `sofa-bridge.js`.
- **`sofa-agent` command loop & reload broadcast:**
  - Starts the `GET /internal/commands` loop **only after `boot.ts` signals `ready`** (preventing boot/sync `chezmoi` overlap). Re-issues immediately on `204`, backs off 1 s..15 s on network/`5xx`, stops on `401`.
  - On `{ id, type: "sync" }`:
    1. Runs `syncDotfiles()` (on error, posts `{ ok: false, error: truncate(msg, 500) }`).
    2. Reloads tmux if `~/.tmux.conf` exists: probes `tmux list-sessions` first (`"skipped"` if absent), then runs `tmux source-file -- ~/.tmux.conf` (`3 s` timeout; `"reloaded"` on `0`, `"error"` with `tmuxError` truncated to `<= 500` chars on failure).
    3. If `tabs.size === 0`, immediately tallies `{ reloaded: 0, deferred: 0, timedOut: 0 }`; otherwise broadcasts `{ type: "reload", syncId: id }` to `tabs` only and resolves as soon as all targeted tabs ack or disconnect (capped at `2_000 ms`).
    4. Posts `PodCommandResult` to `/internal/commands/${id}/result` (treating `404` timed-out sync as non-fatal).
- **`pi-bridge` safe reload:**
  - Registers `/sofa-reload` calling `await ctx.reload(); return;`.
  - On `{ type: "reload", syncId }`:
    - If `context?.isIdle() && !busy && !prompting && subagents.size === 0`: writes `{ type: "reload-ack", syncId, status: "reloading" }` and invokes `pi.sendUserMessage("/sofa-reload", { expandPromptTemplates: true })` inside the **`socket.write` flush callback** (using `socket.end()` on clean close so `reload-ack` is never lost before `session_shutdown`).
    - Otherwise sets `pendingReload = true`, writes `{ type: "reload-ack", syncId, status: "deferred" }`, notifies `ctx.ui.notify(...)`, and triggers reload once `context?.isIdle() && !busy && !prompting && subagents.size === 0` across `agent_settled`, `ui_prompt_end`, `session_compact`, `session_compact_failed`, `session_tree`, an aborted `session_before_tree`, and `subagents` becoming empty.
    - Disconnects from `sofa-agent` right before `/sofa-reload` and starts no second reload meanwhile. If Pi refuses to reload, connects again and retries on the next idle event.
- **`chezmoi` guards (Mac unchanged when `SOFA_WORKSPACE` unset):**
  - `.chezmoiignore`: `{{ if env "SOFA_WORKSPACE" }}` ignoring `.docker/**`, `Pictures/**`, `.config/{mpv,btop,bat,fsh}/**`, and `.config/tmux/plugins/tmux-{resurrect,continuum}/**`.
  - `dot_pi/agent/modify_settings.json.tmpl` & `modify_subagents.json.tmpl`: add `import os` and skip mutating `packages` / `excludedExtensionPackages` when `SOFA_WORKSPACE` is set.
  - `dot_pi/agent/extensions/agent-status.ts`: return early when `process.env.SOFA_WORKSPACE` is set.

### 5. CLI Interface (`apps/cli`)

- Add optional `timeoutMs` parameter to `request()` in `apps/cli/src/api.ts` (sync uses `40_000 ms`).
- Support explicit exit codes in `apps/cli/src/main.ts` so `sofa sync --all [--json]` can write full mixed results to stdout and still exit `1` on partial failure.

| Command | Behavior |
| --- | --- |
| `sofa sync <workspace> [--json]` | `POST /v1/workspaces/<encodeURIComponent(workspace)>/sync` (`40 s` timeout). Prints `Synced <name>: dotfiles applied, tmux reloaded, <N> Pi tab(s) reloaded` (with deferred/timed-out/tmux details if non-zero) or JSON. |
| `sofa sync [--json]` | Lists `running` workspaces (`GET /v1/workspaces`), opens `fzf` when interactive (exit `0` on cancel), errors cleanly if none running or non-interactive. |
| `sofa sync --all [--json]` | Rejects combining with `<workspace>`. If 0 workspaces running: prints `"No running workspaces."` (or `[]` for `--json`) and exits `0`. Otherwise syncs all running workspaces (concurrency 4), prints one line per workspace (or JSON array of discriminated `{ ok: true, ...WorkspaceSyncResponse } | { ok: false, workspaceId, name, error }`), and exits `1` if any failed. |

## Key Decisions & Assumed Defaults

**Decisions:**
- **`workflow_dispatch` (`Actions: Read and write`) over `repository_dispatch` (`Contents: Read and write`):** Gives `nat-e/pi-extensions` CI zero code-push rights to `nat-e/sofa`.
- **Mutable `ghcr.io/nat-e/sofa-workspace:main` + `imagePullPolicy: Always` on `init-workspace`/`workspace`:** Keeps `nat-e/sofa` isolated from cluster-admin `nat-e/klabs`, avoids `sofa-api` restarts, and delivers extension updates in ~30–60 s (with immutable `:sha-...` tags for rollback).
- **Control-plane long-poll (`GET /internal/commands`) over SSH `ForceCommand` or K8s `pods/exec`:** Zero new RBAC, zero Cilium changes, works without an attached terminal.
- **Separate `bootDotfiles()` and `syncDotfiles()` (with `fetch --depth=1` + `reset --hard`):** Eliminates mode flags, structurally prevents `sync` from mutating Pi/extensions, and never fails on dirty/force-pushed dotfiles repos.
- **`.chezmoiignore` pod block + `modify_subagents.json.tmpl` `SOFA_WORKSPACE` skip:** Eliminates `jq` crashes (`dot_docker`), external wallpaper/`gwscli` downloads, and first-boot ordering traps.

**Assumed defaults:**
- **Timeouts:** `25 s` long-poll hold, `3 s` waiter-connect grace (`503`), `20 s` `chezmoi` sync, `3 s` `tmux`, `2 s` `reload-ack`, `30 s` API sync (`504`), `40 s` CLI HTTP timeout, `60–120 s` best-effort boot dotfiles.
- **Syncing a busy/prompting/compacting/subagent Pi tab defers reload until fully idle.**

## Acceptance Criteria (Test Gate)

**`nat-e/sofa` automated checks & tests (`pnpm check` & `pnpm test`):**
- [ ] **Control plane (`apps/api`):**
  - `POST /v1/workspaces/:idOrName/sync` delivers `{ id, type: "sync" }` to `GET /internal/commands`, correlates `POST /internal/commands/:id/result` (`404` on mismatched workspace), coalesces concurrent syncs via singleflight, returns `409`/`503`/`504`/`502` on respective errors, and suppresses `204` request logs via `quietPaths`.
  - `onWorkspaceRevoked()` (including `sleep`) and `syncCoordinator.close()` unblock open long-polls (`204` + `Connection: close`) and reject new syncs (`503`) / new long-polls (`204`) cleanly.
  - `POST /internal/git-credential` checks `Project.repos[]` first, falls back to `{ contents: "read", metadata: "read" }` under distinct `chezmoi-read` cache key only when `path` explicitly names `SOFA_CHEZMOI_REPO`, respects `HARD_DENIED_REPOS ∪ SOFA_GITHUB_DENIED_REPOS`, and never includes it in omitted-`path` `gh` tokens.
  - `buildPod()` sets `imagePullPolicy: "Always"` on `init-workspace` and `workspace` only.
- [ ] **Pod runtime (`packages/pod`):**
  - `bootDotfiles()` and `syncDotfiles()` handle missing `HEAD` or another `origin` vs valid repo (`--depth=1`, `reset --hard`), restore `sofa-bridge.js`, wire `/opt/pi/npm` + `packages` + `subagents.json` on boot only, and leave them untouched on sync.
  - `sofa-agent` starts long-poll only after `ready`, probes `tmux list-sessions` before `tmux source-file`, returns immediately when `tabs.size === 0`, truncates `error`/`tmuxError <= 500`, treats `404` on `/result` as non-fatal, and stops on `401`.
  - `pi-bridge` registers `/sofa-reload` (`ctx.reload()`), flushes `reload-ack` before reloading, defers when busy, prompting, compacting (`session_compact`/`session_compact_failed`), or running subagents (`subagents.size > 0`), and reloads cleanly once idle.
- [ ] **CLI (`apps/cli`):** unit tests cover `sofa sync <ws>`, `fzf` picker + cancel (`0`), `--all` (0 running -> `0`; mixed success/failure -> prints full output/JSON and exits `1`), rejecting `<ws> --all`, and `40 s` timeout.
- [ ] **Workspace image CI (`workspace-image.yml`):** runs on `pull_request` (smoke-tested with `scripts/workspace-smoke-test.sh` + Pi extension load check + mock `chezmoi` check, no cache-write/push), pushes `:main` and `:sha-...` on `main`/`workflow_dispatch`, and hits GHA cache on all layers above Layer N when triggered by `pi-extensions`.

**`nat-e/pi-extensions`, `nat-e/klabs`, `chezmoi`, & live end-to-end verification:**
- [ ] **Fast extension & Pi bumps E2E:** pushing to `nat-e/pi-extensions` `main` triggers `workflow_dispatch` (`Actions: write` only), hits 100% cache above Layer N, and a new workspace boots with the change and zero `klabs` PR or `sofa-api` restart.
- [ ] **Live `sofa sync` E2E:** pushing a change to private `nat-e/dotfiles` and running `sofa sync <workspace>` applies cleanly inside the running pod, reloads tmux and idle Pi tabs (deferring busy/subagent tabs), preserves `sofa-bridge.js`, and leaves `settings.json["packages"]` and Pi's version untouched.
- [ ] **Mac regression check (`chezmoi apply`):** on the Mac (`SOFA_WORKSPACE` unset), `settings.json`, `subagents.json`, `.docker`, and `agent-status.ts` behave identically to before.

**High-risk areas (human diff check required):** `SOFA_CHEZMOI_REPO` read-only fallback & denylist in `apps/api/src/github.ts`, `SOFA_DISPATCH_TOKEN` minimal `Actions: write` permission in `nat-e/pi-extensions`, `WorkspaceSyncCoordinator` shutdown/revocation cleanup, and verifying `sofa sync` never mutates `settings.json["packages"]` or `/opt/pi/npm`.
