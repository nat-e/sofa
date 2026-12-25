# Push branches and open pull requests from a workspace

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-60](https://linear.app/kotor/issue/INF-60/push-branches-and-open-pull-requests-from-a-workspace)

## Goal & Outcome

Let Pi clone private project repos, push branches, and open or inspect pull requests with `git`, `git-lfs`, and `gh` inside any workspace pod—across multi-day sessions and dotfile syncs—without ever storing a long-lived GitHub credential inside a pod. Tokens are minted on demand by `sofa-api` as short-lived (1-hour) GitHub App installation tokens scoped strictly to the workspace's declared repos and access level, with `klabs` unconditionally blocked at both GitHub and the control plane.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Shared contract (`packages/contract`):** additive `GitCredentialRequestSchema` and `GitCredentialResponseSchema` (`MIN_CLI_VERSION` stays `"0.2.0"`), exporting `RepoAccessSchema`/`RepoAccess`, and adding `access: RepoAccessSchema.default('branches')` to `BootConfigSchema.repos[]`.
  - **Control plane (`apps/api`):** zero-dependency RS256 GitHub App client (`apps/api/src/github.ts`, using Node 26 `node:crypto`), bounded per-workspace in-memory token cache with canonical repo-list keys, singleflight deduplication, and `onWorkspaceRevoked` eviction (`WorkspaceManager.remove()` and failed starts; `onWorkspaceFailed` evicts too, for crashes the reconciler finds), hardcoded `klabs` denylist, `POST /internal/git-credential` on `:8082`, optional GitHub App env config (clean boot with `503 GITHUB_NOT_CONFIGURED` when unset), `GIT_TERMINAL_PROMPT=0` on workspace pods, and passing `repo.access` in `buildBootConfig()`.
  - **Pod runtime (`packages/pod`):** `git-credential` RPC handler on `sofa-agent`'s `/tmp/sofa-agent.sock` (tracked separately from Pi `tabs`, returning structured NDJSON errors), `/opt/sofa/sofa-git-credential.mjs` (`git` + `git-lfs` credential helper), `/opt/sofa/sofa-gh.mjs` (on-demand `gh` wrapper), and a shell-injection-safe, non-clobbering local `pre-push` guardrail hook in `boot.ts` for `branches`-access repos.
  - **Workspace image (`images/workspace/Dockerfile`):** real `gh` installed explicitly at `/usr/bin/gh` (never `/usr/local/bin/gh`), baked `/etc/gitconfig` (`credential.https://github.com.helper`, `useHttpPath = true`, SSH-to-HTTPS `insteadOf` rewrite for `github.com`, fallback `[user]` identity), executable `/opt/sofa/{sofa-git-credential.mjs,sofa-gh.mjs}` with pinned system Node 26 shebang, and `/usr/local/bin/gh -> /opt/sofa/sofa-gh.mjs` (keeping Pi as the last layer).
- **In scope (`nat-e/klabs`):**
  - `k8s/components/sofa/secrets/sofa-github-app.yaml`: separate `SopsSecret` (`Secret/sofa-github-app`, `sync-wave: "-1"`) in `Namespace/sofa` only (referenced in `kustomization.yaml` once encrypted).
  - `k8s/components/sofa/deployment_api.yaml`: optional `secretKeyRef` env vars for `SOFA_GITHUB_APP_ID`, `SOFA_GITHUB_INSTALLATION_ID`, `SOFA_GITHUB_OWNER`, and `SOFA_GITHUB_APP_PRIVATE_KEY`.
  - `k8s/components/sofa/network_policy.yaml`: public HTTPS (`TCP 443`) egress on `CiliumNetworkPolicy/sofa-api` using `sofa-workspaces`'s full IPv4 + IPv6 `toCIDRSet` exclusion list so `sofa-api` can reach `api.github.com` while staying blocked from RFC1918, Tailscale, link-local, and cluster/node public IPs.
- **Out of scope:**
  - Database schema changes or Prisma migrations (INF-56/INF-57 already store `Project.repos[]`, `Repo.access`, `Workspace.kind`, `Workspace.state`, and `Workspace.tokenHash`).
  - `apps/cli` changes.
  - Non-GitHub Git hosts, GitHub Enterprise Server, or SSH-key Git auth in pods.
  - GitHub webhook ingestion, PR-link tracking (`WorkspaceLink`), and `triage` workspace creation (Phase 4; INF-60 enforces `triage` read-only scoping upfront).

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph pod ["Workspace Pod ws-&lt;id&gt; (ns: sofa-workspaces)"]
    GIT["git / git-lfs\n(/etc/gitconfig: useHttpPath=true)"]
    GH["/usr/local/bin/gh\n(/opt/sofa/sofa-gh.mjs wrapper)"]
    CRED["/opt/sofa/sofa-git-credential.mjs"]
    AGENT["sofa-agent\n(/tmp/sofa-agent.sock,\nholds SOFA_WORKSPACE_TOKEN)"]
    REALGH["/usr/bin/gh\n(GH_TOKEN in child env only)"]

    GIT --> CRED -->|"NDJSON RPC"| AGENT
    GH -->|"NDJSON RPC"| AGENT
    GH -->|"exec with GH_TOKEN"| REALGH
  end

  subgraph ns_sofa ["Namespace: sofa"]
    SEC[("Secret/sofa-github-app\nApp ID · Install ID · Owner · PEM")]
    API["sofa-api (:8082)\nPOST /internal/git-credential\nscope + denylist + cache"]
    SEC -.->|"optional env"| API
  end

  GHAPI["api.github.com\nPOST /app/installations/:id/access_tokens"]
  GHWEB["github.com\n(Git HTTPS / LFS)"]

  AGENT -->|"POST :8082/internal/git-credential\nBearer workspace token"| API
  API -->|"RS256 App JWT (node:crypto)\nscoped repos + perms"| GHAPI
  GIT -.->|"HTTPS + 1h token"| GHWEB
  REALGH -.->|"HTTPS + 1h token"| GHAPI
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `packages/contract` | `GitCredentialRequestSchema`, `GitCredentialResponseSchema`, exported `RepoAccessSchema`, `BootConfigSchema.repos[].access` | Hardcode cluster-specific repo denylists or import Node/HTTP code |
| `apps/api/src/github.ts` | RS256 App JWT signing (`node:crypto`), GitHub token exchange (`redirect: 'error'`), strict `<owner>/<repo>` parser, `klabs` denylist, permission scoping, bounded per-workspace cache + singleflight dedup | Log PEM keys, JWTs, or minted tokens; mint tokens for `klabs` or non-project repos |
| `apps/api` internal routes (`:8082`) | Exact check order (bearer auth `starting \| running` -> config -> schema -> scope -> GitHub), `POST /internal/git-credential`, `onWorkspaceRevoked` cache eviction | Expose credential routes on `:8080` or `:8081`; issue tokens for `sleeping`/`asleep`/`failed`/`archived` workspaces |
| `packages/pod` (`sofa-agent`, `sofa-git-credential.mjs`, `sofa-gh.mjs`, `boot.ts`) | Forwarding credential RPCs over `/tmp/sofa-agent.sock` (separate from Pi `tabs`), formatting git credential output, injecting `GH_TOKEN` into `/usr/bin/gh`, installing shell-safe `pre-push` guardrail | Write tokens to disk (no `hosts.yml` token file); expose `SOFA_WORKSPACE_TOKEN` to `git`, `gh`, or shells |
| `images/workspace/Dockerfile` | Real `gh` at `/usr/bin/gh`, `/etc/gitconfig` (survives `chezmoi apply`), `/opt/sofa/{sofa-git-credential.mjs,sofa-gh.mjs}`, `/usr/local/bin/gh` symlink | Embed any GitHub secret or overwrite user `~/.gitconfig` |
| `klabs/k8s/components/sofa` | `SopsSecret` `sofa-github-app.yaml`, optional env on `Deployment/sofa-api`, strict TCP `443` `toCIDRSet` egress on `sofa-api` | Place `sofa-github-app` in `sofa-workspaces` or mount it on `sofa-gateway` |

**Dependency direction:** `apps/api` and `packages/pod` both depend on `packages/contract`. Inside the pod, `sofa-git-credential.mjs` and `sofa-gh.mjs` talk only to `sofa-agent` over `/tmp/sofa-agent.sock`, and only `sofa-agent` talks to `sofa-api-internal:8082`.

## Data Model & Interfaces

No database schema changes. Existing `Workspace` (`kind`, `state`, `tokenHash`) and `Project.repos[]` (`url`, `defaultBranch`, `access`) tables provide all required state.

### 1. Shared Contract (`packages/contract`)

- Export `RepoAccessSchema` and `RepoAccess` from `packages/contract/src/project.ts` and `index.ts`.
- Add `access: RepoAccessSchema.default('branches')` to `BootConfigSchema.repos[]` (`packages/contract/src/boot-config.ts`) and populate it in `buildBootConfig()` (`apps/api/src/workspace-manifests.ts`).
- Additive credential schemas:

```ts
export const GitCredentialRequestSchema = z.strictObject({
  host: z.string().trim().min(1).max(255),
  path: z.string().trim().min(1).max(512).optional(),
});
export type GitCredentialRequest = z.infer<typeof GitCredentialRequestSchema>;

export const GitCredentialResponseSchema = z.object({
  username: z.string(),
  password: z.string(),
  expiresAt: z.iso.datetime(),
});
export type GitCredentialResponse = z.infer<typeof GitCredentialResponseSchema>;
```

### 2. Internal Control-Plane Endpoint (`apps/api`, `:8082`)

`ApiErrorCode` adds `'FORBIDDEN'`, `'GITHUB_NOT_CONFIGURED'`, and `'GITHUB_API_ERROR'`.

**Strict check order on `POST /internal/git-credential`:**
1. **Bearer auth (`401 UNAUTHORIZED`):** load workspace (`id`, `kind`, `state`, `tokenHash`, `project.repos`) in one token-verified query; allowlist ONLY `state === 'starting' || state === 'running'` (`sleeping`, `asleep`, `failed`, `archived`, `queued`, `proposed`, or bad token -> `401` even when GitHub App is unconfigured!).
2. **Configuration gate (`503 GITHUB_NOT_CONFIGURED`):** if all 4 required GitHub App env vars (`SOFA_GITHUB_APP_ID`, `SOFA_GITHUB_INSTALLATION_ID`, `SOFA_GITHUB_OWNER`, `SOFA_GITHUB_APP_PRIVATE_KEY`) are unset, return `503`. At startup, if partially set (ignoring optional `SOFA_GITHUB_DENIED_REPOS`), IDs don't match `/^[1-9]\d*$/`, owner is invalid, or `crypto.createPrivateKey(pem)` fails or `privateKey.asymmetricKeyType !== 'rsa'`, throw and abort startup.
3. **Request validation (`400 VALIDATION_ERROR`):** parse JSON with `GitCredentialRequestSchema`.
4. **Host, path, denylist & scope (`403 FORBIDDEN` / `400 VALIDATION_ERROR`):**
   - Require `host.toLowerCase() === 'github.com'`; else `403 FORBIDDEN`.
   - Share one strict `<owner>/<repo>` parser between request `path` and `Project.repos[].url`: reject raw `..`, `?`, `#`, `\`, `%`, whitespace, control chars, and non-empty `url.port` **before** URL normalization. On request `path` only, strip leading/trailing `/`, strip an optional exact trailing `/info/lfs` or `/info/lfs/objects/batch` (for `git-lfs` with `useHttpPath = true`), then strip optional case-insensitive `.git` before matching exact `<owner>/<repo>` (`owner`: `/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/`, `repo`: `/^[A-Za-z0-9._-]+$/` excluding `.`/`..`). Malformed `path` returns `400 VALIDATION_ERROR`.
   - `HARD_DENIED_REPOS = new Set(['klabs'])` (unioned with optional comma-separated `SOFA_GITHUB_DENIED_REPOS`), checked case-insensitively on both requested `path` and every parsed `Project.repos[]` entry.
   - Match `Project.repos[]` URLs with `owner.toLowerCase() === SOFA_GITHUB_OWNER.toLowerCase()`. If a project lists duplicate URLs pointing to the same canonical GitHub repo with different `access` levels, **least privilege wins** (`read` overrides `branches`/`direct`). Always pass the canonical repo name from `Project.repos[]` (never the raw request string) to GitHub.

**Permission scoping matrix:**

| Request | Workspace `kind` & repo `access` | GitHub `repositories` | GitHub `permissions` |
| --- | --- | --- | --- |
| `path` given, repo is `klabs` (or denied) | Any | *(rejected)* | `403 FORBIDDEN` |
| `path` given, repo not in `Project.repos[]` or wrong owner | Any | *(rejected)* | `403 FORBIDDEN` |
| `path` given, matched repo | `kind === 'triage'` OR `repo.access === 'read'` | `[canonicalRepo]` | `{ contents: "read", pull_requests: "read", metadata: "read" }` |
| `path` given, matched repo | `task \| desk \| job` AND `repo.access` in `branches \| direct` | `[canonicalRepo]` | `{ contents: "write", pull_requests: "write", metadata: "read" }` |
| `path` omitted (`gh` outside a repo) | `kind === 'triage'` OR all allowed repos are `read` | all allowed project GitHub repos | `{ contents: "read", pull_requests: "read", metadata: "read" }` |
| `path` omitted (`gh` outside a repo) | `task \| desk \| job` with >= 1 writable repo | **only** allowed project GitHub repos where `access !== 'read'` | `{ contents: "write", pull_requests: "write", metadata: "read" }` |
| `path` omitted, 0 allowed GitHub repos (e.g. `life`) | Any | *(rejected)* | `403 FORBIDDEN` |

**Token minting, bounded cache & error mapping (`apps/api/src/github.ts`):**
- **App JWT (RS256 via `node:crypto`):** header `{"alg":"RS256","typ":"JWT"}`, payload `{ iss: appId, iat: nowSec - 60, exp: nowSec + 300 }` (well inside GitHub's 600 s max).
- **Token exchange:** `POST https://api.github.com/app/installations/${installationId}/access_tokens` with `redirect: 'error'`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: sofa-api`, and `AbortSignal.timeout(10_000)`.
- **Response validation & error mapping:** on `201`, validate `{ token: non-empty string without \r/\n/\0, expires_at: valid ISO datetime }`. Map GitHub `404`/`422` -> `403 FORBIDDEN`; map every other non-`201` status (`400`, `401`, `403`, `429`, `3xx`, `5xx`), malformed `201` JSON, timeout, or network error -> `502 GITHUB_API_ERROR`. Never log PEMs, JWTs, or minted tokens.
- **Bounded, race-free in-memory cache:**
  - Key: `${workspaceId}:${permission}:${sortedCanonicalLowerRepos.join(',')}` (case-variant immune, automatically misses if `Project.repos[]` is edited, and shares one entry across `git` and `gh` for single-repo projects).
  - Reused while `expiresAt - now > 5 min` with singleflight dedup (`inFlight` map). Hard cap `maxEntries = 256` (pruning expired then evicting oldest).
  - Evict via `onWorkspaceRevoked?: (workspaceId: string) => void` wired into `WorkspaceManager.remove()` and failed starts. `main.ts` also evicts in the `onWorkspaceFailed` that `WorkspaceManager` and `Reconciler` share, for crashes the reconciler finds. `clearWorkspace(workspaceId)` bumps a per-workspace revocation generation counter so an in-flight `fetch()` completing after revocation never re-populates the cache.

### 3. Pod Runtime & Workspace Image (`packages/pod`, `images/workspace`)

- **`sofa-agent` IPC extension (`/tmp/sofa-agent.sock`):**
  - Recognizes `{ type: "git-credential", host: string, path?: string }` NDJSON requests alongside `{ type: "state", ... }`.
  - Tracks RPC sockets separately from Pi `tabs` (destroying both in `close()`, gating `this.onChange()` on `this.tabs.delete(socket)` so helper disconnects never trigger `/internal/report`).
  - Returns `{ ok: false, code, message }` on invalid JSON or failed upstream calls (checking `socket.writable`), and forwards valid requests to `${SOFA_API_INTERNAL_URL}/internal/git-credential` with `Authorization: Bearer ${SOFA_WORKSPACE_TOKEN}` (10 s timeout), never logging `password`.
- **Baked `/etc/gitconfig` (`images/workspace/Dockerfile`):**
  ```ini
  [user]
  	name = Sofa
  	email = sofa@k-labs.io
  [credential "https://github.com"]
  	helper =
  	helper = /opt/sofa/sofa-git-credential.mjs
  	useHttpPath = true
  [url "https://github.com/"]
  	insteadOf = git@github.com:
  	insteadOf = ssh://git@github.com/
  ```
  - Active before `boot.ts` clones private repos and immune to `chezmoi apply` / `sofa sync` (while `chezmoi`'s `~/.gitconfig` overrides `[user]`). Rewrites SSH URLs (including `gh` with `git_protocol: ssh`) to HTTPS.
- **Image packaging (`images/workspace/Dockerfile`):** install real `gh` via `apt` at `/usr/bin/gh` (never `/usr/local/bin/gh`); build `/opt/sofa/{sofa-git-credential.mjs,sofa-gh.mjs}` (`0755`) with a pinned shebang (`#!/usr/bin/node` — the image's Node 26 binary, immune to `mise` Node overrides) and symlink `/usr/local/bin/gh -> /opt/sofa/sofa-gh.mjs`.
- **`/opt/sofa/sofa-git-credential.mjs`:**
  - On `store` or `erase`: exit `0` immediately.
  - On `get`: reads stdin lines until blank line/EOF, trimming trailing `\r` and splitting on the **first** `=` only; ignores non-`https` or non-`github.com` hosts (exit `0`, empty stdout); omits `path` if empty. Queries `/tmp/sofa-agent.sock` (15 s timeout). Rejects `\r`/`\n`/`\0` in `username`/`password` and checks `Number.isFinite` on `password_expiry_utc` before writing `username=`, `password=`, `password_expiry_utc=`. On failure writes `sofa-git-credential: <message>` to stderr and exits `1`.
  - `buildWorkspacePod` sets `GIT_TERMINAL_PROMPT=0` on `workspace`.
- **`/opt/sofa/sofa-gh.mjs`:**
  - Bypasses token fetch and execs `/usr/bin/gh` directly only when `Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN)`, `argv.length === 0`, `argv[0]` is `help`/`version`/`--version`, or `--help`/`-h` appears before `--` (except `-h` in `auth`, `config` and `repo create`/`new`/`edit`, where it takes a value; never bypassing on `-v`).
  - Otherwise resolves optional `host` + `path` in priority order (stopping `-R`/`--repo` flag scan at `--` and handling `-R val`, `--repo val`, `--repo=val`): CLI `-R`/`--repo` -> `GH_REPO` -> `git remote get-url origin` (5 s timeout). Supports `[HOST/]OWNER/REPO` (`github.com/owner/repo`), `https://github.com/...`, `git@github.com:...`, `ssh://git@github.com/...`, `owner/repo`, and `GH_HOST` (passing non-`github.com` hosts explicitly or omitting `path` for non-GitHub `origin` remotes so a non-GitHub target never requests a GitHub token under a bogus host).
  - Fetches token from `/tmp/sofa-agent.sock` (15 s timeout), spawns `/usr/bin/gh` with `GH_TOKEN=<password>`, forwards `SIGINT`/`SIGTERM`, and propagates exit code or `128 + signalNumber` on signal termination.
- **Shell-safe `pre-push` guardrail (`boot.ts`):**
  - Runs after `checkOut()` (including on pod restarts) for every repo with `access === 'branches'`: sets `sofa.protectedRef` to `refs/heads/<defaultBranch>` in the repo's Git config, so that a changed default branch takes effect on restart. If `.git/hooks/pre-push` is absent, writes a static, executable `0755` POSIX `sh` hook reading `while IFS=' ' read -r _ _ remote_ref _; do` and comparing `remote_ref` against `git config --get sofa.protectedRef` (blocking both pushes and branch deletes to `defaultBranch` with zero shell interpolation).
  - **Security boundary honesty:** This local hook is an ergonomic guardrail; GitHub branch protection / rulesets on `defaultBranch` remain the authoritative enforcement boundary.

### 4. `klabs` Manifests & One-Time GitHub App Setup

- **`k8s/components/sofa/secrets/sofa-github-app.yaml`:** `SopsSecret` (`sync-wave: "-1"`) rendering `Secret/sofa-github-app` in `Namespace/sofa` (`app-id`, `installation-id`, `owner`, `private-key`), included in `kustomization.yaml` once encrypted.
- **`k8s/components/sofa/deployment_api.yaml`:** four optional `secretKeyRef` env vars (`name: sofa-github-app`, `optional: true`).
- **`k8s/components/sofa/network_policy.yaml`:** add public internet `TCP 443` egress to `CiliumNetworkPolicy/sofa-api` using `sofa-workspaces`'s full IPv4 + IPv6 `toCIDRSet` exclusion list (`0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `224.0.0.0/4`, `240.0.0.0/4`, CX33 & `kflix` public IPv4s, plus IPv6 private/special/node `/64`s), keeping `sofa-api`'s existing `kube-apiserver` egress intact.
- **One-time GitHub App setup:** private GitHub App owned by `nat-e` with Repository permissions **Contents: Read and write**, **Pull requests: Read and write**, **Metadata: Read-only**; installed with **"Only select repositories"** on workspace-allowed repos only (**never `klabs`**).

## Key Decisions & Assumed Defaults

**Decisions:**
- **On-demand `/usr/local/bin/gh` wrapper over background `~/.config/gh/hosts.yml` refresh:** Zero idle GitHub API traffic, zero token files on disk/backups, zero conflict with `chezmoi`'s `~/.config/gh/`, and per-repo scoping in mixed `read`+`branches` projects.
- **Baked `/etc/gitconfig` (`useHttpPath = true`, SSH->HTTPS `insteadOf`) over `~/.gitconfig`:** Works before `boot.ts` clones private repos, survives `chezmoi apply`, sends exact repo path (plus `/info/lfs` for `git-lfs`), and keeps `gh` with `git_protocol: ssh` working seamlessly.
- **Node 26 built-in `node:crypto` RS256 signing + `fetch` (`redirect: 'error'`) over Octokit / `jsonwebtoken`:** ~100 lines, zero external dependencies.
- **Canonical cache key `${workspaceId}:${permission}:${sortedCanonicalLowerRepos}` + `maxEntries: 256` + revocation generation guard:** Prevents case-variant cache bypass, stale tokens after project edits, and in-flight post-revocation cache resurrection.
- **Least privilege on duplicate repo URLs & excluding `read` repos from project-wide write tokens:** Prevents any `read`-only repo from ever receiving write rights.

**Assumed defaults:**
- **Cache expiry margin:** `5 minutes` before `expires_at` (~55 min effective cache TTL on 1-hour GitHub tokens).
- **Minimal GitHub App permissions:** `contents`, `pull_requests`, and `metadata: read` only.
- **Fallback git identity in `/etc/gitconfig`:** `Sofa <sofa@k-labs.io>` (overridden by `chezmoi`'s `~/.gitconfig`).

## Acceptance Criteria (Test Gate)

**`nat-e/sofa` automated checks & tests:**
- [ ] `pnpm check` and `pnpm test` pass cleanly.
- [ ] **GitHub App client (`apps/api/src/github.ts`):**
  - Verifies RS256 JWT header, claims (`iss`, `iat = now - 60`, `exp = now + 300`), and signature via `crypto.verify`; verifies `access_tokens` request payload, headers, `redirect: 'error'`, and timeout handling.
  - Verifies startup: all 4 env vars unset -> disabled (`503`, even if `SOFA_GITHUB_DENIED_REPOS` is set); partial vars, `"0"`/non-numeric ID, invalid owner, or non-RSA/invalid PEM -> throws on startup.
  - Verifies caching: repeat hits & case variants (`Watch_Club` vs `watch_club`) share one entry; concurrent requests deduplicate via singleflight; project repo edit misses stale cache; `maxEntries` bounds memory; `clearWorkspace()` drops cached tokens and blocks in-flight `fetch()` from re-caching.
  - Verifies GitHub `404`/`422` -> `403 FORBIDDEN`, `400`/`401`/`403`/`429`/`3xx`/`5xx`/malformed `201`/timeout -> `502 GITHUB_API_ERROR`, and logs never contain PEM, JWT, or token strings.
- [ ] **Internal endpoint (`POST /internal/git-credential` integration tests):**
  - Check order: bad/revoked/`sleeping` token returns `401` even when GitHub App is unconfigured (while public-repo `boot.ts` clone still works when unconfigured).
  - Enforces full permission matrix (`task`/`desk`/`job` vs `triage`, `read` vs `branches`/`direct`, duplicate repo URLs -> least privilege `read`, omitted `path` on mixed project -> writable repos only, 0-repo project -> `403`).
  - Accepts `git-lfs` paths (`nat-e/watch_club.git/info/lfs` and `/info/lfs/objects/batch`); rejects arbitrary extra segments, path traversal (`nat-e/watch_club/../../klabs`), `klabs` (any casing, with/without `.git`, with `/info/lfs`, or omitted `path`), unlisted/wrong-owner repos, and non-`github.com` hosts with `403`/`400`.
- [ ] **Pod runtime (`packages/pod` unit tests):**
  - `sofa-agent` answers `{ type: "git-credential" }` RPCs without mutating Pi `tabs` or emitting `/internal/report`, returns structured errors on invalid RPCs, and never exposes `SOFA_WORKSPACE_TOKEN`.
  - `sofa-git-credential.mjs` splits stdin on first `=`, trims `\r`, omits empty `path`, rejects `\r`/`\n`/`\0` in output fields, verifies finite `password_expiry_utc`, ignores non-GitHub hosts and `store`/`erase`, and exits `1` on refusal.
  - `sofa-gh.mjs` handles `-R`/`--repo` (stopping at `--`), `[HOST/]OWNER/REPO`, `GH_HOST`, `GH_REPO`, `origin` (HTTPS & SSH), bypasses only on non-empty `GH_TOKEN`/`GITHUB_TOKEN` or `--help`/`-h`/`--version`/`version`/`help` (NOT `-v`), propagates signals (`128 + sig`), and writes zero files to disk.
  - `boot.ts` installs shell-safe `pre-push` hook on `branches` repos (including on restart when absent), safely handles metacharacters in `defaultBranch`, blocks both push and delete of `refs/heads/<defaultBranch>`, and leaves `direct`/`read` repos untouched.

**`nat-e/klabs` & live end-to-end verification on `klabs-kflix-2770800`:**
- [ ] `klabs` `checks.yml` passes, Argo CD syncs `Secret/sofa-github-app` into `Namespace/sofa` only, and `sofa-api` stays Ready; negative check confirms `sofa-api` cannot reach RFC1918, Tailscale, link-local, or node public IPs on `:443`.
- [ ] **Private clone, push & PR:** starting a workspace for a private project repo (`nat-e/sofa`) clones cleanly during `boot.ts`, preserves Nathan's `user.name`/`user.email`, pushes a `sofa/<name>` branch, creates/closes a draft PR via `gh pr create` / `gh pr close` (even with `chezmoi`'s `git_protocol: ssh`), and keeps working past the 1-hour token lifetime.
- [ ] **Isolation & `klabs` denial (inside a running workspace pod):** `git ls-remote https://github.com/nat-e/klabs.git`, `gh repo view nat-e/klabs`, and unlisted private repos fail with `403`; `SOFA_WORKSPACE_TOKEN` is absent from shell/Pi env; no token exists in `~/.config/gh/hosts.yml` or `/workspace`; after `sofa rm`, old token gets `401`.

**High-risk areas (human diff check required):** `klabs` hard denylist & repo/owner parser in `apps/api/src/github.ts`, permission scoping for `triage` and mixed `read`/`branches` projects, `SopsSecret` `sofa-github-app.yaml` placement (`sofa` only), `CiliumNetworkPolicy/sofa-api` TCP `443` `toCIDRSet`, and zero secret logging.
