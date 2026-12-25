# Work on Watch Club in a Sofa workspace

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-61](https://linear.app/kotor/issue/INF-61/work-on-watch-club-in-a-workspace)

## Goal & Outcome

Let Watch Club run its full dev stack, database migrations, dev catalog, and web end-to-end tests inside a Sofa workspace pod—where Postgres, Radarr, Sonarr, Sportarr, and Chaptarr already run as sidecar containers on fixed native ports and there is no `docker` command—while keeping local Mac Worktrunk worktrees working identically with zero regressions.

## Scope & Non-Goals

- **In scope (`nat-e/watch_club`, targeting the `rust` branch):**
  - **External-services mode (`DEV_SERVICES=external`, also implied by `SOFA_WORKSPACE`):** opt-in mode that skips every `docker compose` call and targets pre-running services on fixed `localhost` ports; local Mac worktrees default to `docker` unchanged.
  - **Idempotent workspace setup (`scripts/workspace/setup.sh`):** single `setupCommand` safe to repeat on both nightly `sofa prepare` and every workspace start (cold or from a prepared copy).
  - **Shared Postgres wait helper (`scripts/dev/postgres.sh`):** replaces the inline `docker compose` string in `package.json`'s `dev:shared` so `process-compose.yaml`'s `database` step works with or without Docker.
  - **Catalog script (`scripts/catalog.sh`):** extracts Git LFS media restoration into a shared path so external-services mode restores `tmp/catalog/` without invoking Docker, preserving the `tmp/catalog` directory inode (critical for Kubernetes `subPath` bind mounts into `*arr` sidecars).
  - **Seed binary (`apps/server/src/bin/seed/`):** reads optional `RADARR_URL`, `SONARR_URL`, `SPORTARR_URL`, and `CHAPTARR_URL` overrides (defaulting to `http://localhost:4103..4106`) and deduplicates `queue_media_imports` jobs so repeated setup runs don't enqueue duplicate imports.
  - **Web dev server (`apps/web/vite.config.ts`), `scripts/dev.mjs`, and `turbo.json`:** binds dual-stack `::` (`server.host = true`) when `SOFA_WORKSPACE` or `SOFA_PREVIEW_URL_WEB` is set, adds `SOFA_PREVIEW_URL_WEB`'s exact hostname to `server.allowedHosts`, surfaces `SOFA_PREVIEW_URL_{WEB,EXPO}` in `scripts/dev.mjs`, and declares the new env vars in `turbo.json` `globalPassThroughEnv` so Biome's `noUndeclaredEnvVars` passes.
  - **Web E2E bootstrap (`scripts/e2e/start.sh`):** uses direct `psql` (single constructed URI, never mixing URI + `--dbname`), skips `e2e-expo` in external/non-macOS mode, and uses portable SHA-1 hashing (`shasum` / `sha1sum`) so `pnpm test:e2e --target web` runs on Linux pods without Docker.
  - **Canonical Sofa project YAML:** exact `watch_club` project config matching INF-56/INF-57's `ProjectConfigSchema` (including `POSTGRES_INITDB_ARGS: "-c max_connections=500"`, `repos/watch_club/tmp/catalog`, and ephemeral runtime mounts `/var/run/postgresql` and `/run`).
- **Out of scope:**
  - Changing `.config/wt.toml` or `scripts/worktree/{setup,teardown,update_primary,open,prototypes}.sh` (local Mac worktrees stay untouched).
  - Modifying `.harness/` or rewriting `docs/dev.md`.
  - Mobile simulator/emulator E2E runs inside Linux pods (iOS Simulator / Android Emulator remain Mac-only per Sofa's `docs/spec.md`) and Expo-over-HTTPS proxy tweaks (Phase 0 Test 6 / Phase 2).
  - Committing Radarr/Sonarr/Sportarr/Chaptarr SQLite snapshots to the public `watch_club` repo.
- **Image dependency (`INF-57`):** Sofa's `images/workspace/Dockerfile` ships `postgresql-client` (`psql`, `pg_isready`) and Chromium Linux shared runtime libraries so `scripts/e2e/start.sh` and `pnpm test:e2e --target web` work cleanly in non-root pods.

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph env [Mode Selection]
    CFG["DEV_SERVICES=external\nor SOFA_WORKSPACE set"]
  end

  subgraph setup [One-Command Entrypoints]
    WS["scripts/workspace/setup.sh\n(Sofa setupCommand)"]
    WT["scripts/worktree/setup.sh\n(Mac wt hook, unchanged)"]
  end

  subgraph shared [Mode-Aware Dev Scripts]
    PG["scripts/dev/postgres.sh\n(pnpm dev:shared)"]
    CAT["scripts/catalog.sh\n(pnpm catalog)"]
    E2E["scripts/e2e/start.sh\n(pnpm test:e2e)"]
  end

  subgraph apps [App Runtime]
    PC["process-compose.yaml\n(devCommand via --use-uds)"]
    VITE["apps/web/vite.config.ts\n(host + allowedHosts)"]
    SEED["apps/server/src/bin/seed\n(*ARR_URL overrides + job dedup)"]
  end

  subgraph backends [Backends]
    DOCKER["Local Mac: Docker Compose\n(PG :5433, *arr :4103-4106)"]
    SIDECAR["Sofa Pod: Sidecars on localhost\n(PG :5432, *arr :7878/8989/1867/8789)"]
  end

  WS -->|writes non-secret .env| CFG
  CFG --> PG & CAT & E2E & VITE
  WS --> PG & CAT & SEED
  PC --> PG & VITE
  WT --> PG & DOCKER
  PG & CAT & E2E -->|docker mode| DOCKER
  PG & CAT & E2E & SEED -->|external mode| SIDECAR
```

| File / Module | Owns | Must not |
| --- | --- | --- |
| `scripts/workspace/setup.sh` | Refusing accidental local runs, writing non-secret `.env` atomically, clearing dead `.process-compose.sock`, running all setup/build/seed steps via `mise exec --` | Call `docker`; run without `DEV_SERVICES=external` or `SOFA_WORKSPACE`; write secret keys (`TMDB_API_TOKEN`, `HARDCOVER_API_TOKEN`, `ENCRYPTION_KEY`) to `.env` |
| `scripts/dev/postgres.sh` | Starting Postgres via `docker compose` (default) OR waiting for external Postgres at `DATABASE_URL` (`pg_isready` + Node TCP fallback) | Hardcode port `5433` or require `docker` in external mode |
| `scripts/catalog.sh` | Restoring Git LFS media clips into `tmp/catalog/` in place (preserving directory inode); Docker volume snapshot restore & `compose up` in Docker mode only | Call `docker`, `rm -rf "$media"`, or overwrite live sidecar `/config` SQLite files in external mode |
| `scripts/e2e/start.sh` | Creating/copying E2E template DB via direct `psql` (single URI per DB) and skipping `e2e-expo` in external/Linux mode | Mix URI + `--dbname` in `psql`; depend on `docker` or macOS-only `shasum` |
| `apps/server/src/bin/seed/` | Reading optional `*ARR_URL` overrides (`4103..4106` defaults) and skipping duplicate `queue_media_imports` enqueue | Fail the whole seed when an unseeded `*arr` sidecar refuses the snapshot API key |
| `apps/web/vite.config.ts` | Binding dual-stack `::` (`host: true`) when `SOFA_WORKSPACE` or `SOFA_PREVIEW_URL_WEB` is set, and allowing `SOFA_PREVIEW_URL_WEB`'s exact hostname | Set `allowedHosts: true`; hardcode `server.ws` to `wss:443` |
| `scripts/dev.mjs` & `turbo.json` | Surfacing `SOFA_PREVIEW_URL_{WEB,EXPO}` when set; declaring `DEV_SERVICES`, `SOFA_WORKSPACE`, `SOFA_PREVIEW_URL_*` in `globalPassThroughEnv` | Change default local Mac output or bust Turborepo caches |

**Dependency direction:** `watch_club` depends only on plain environment variables (`DEV_SERVICES`, `SOFA_WORKSPACE`, `SOFA_PREVIEW_URL_*`, `DATABASE_URL`, `*ARR_URL`). It has zero runtime or build dependency on `nat-e/sofa`.

## Data Model & Interfaces

### 1. Environment Variable Contract

| Variable | Default (Local Mac) | Sofa Workspace (`.env` or pod env) | Owner |
| --- | --- | --- | --- |
| `DEV_SERVICES` | unset (`docker`) | `external` (in `.env`) | `scripts/workspace/setup.sh` |
| `SOFA_WORKSPACE` | unset | set by Sofa pod runtime | Sofa (INF-57) |
| `SOFA_PREVIEW_URL_WEB` | unset | `https://web-<token>.<preview-domain>` (optional in Phase 1) | Sofa (Phase 2) |
| `SOFA_PREVIEW_URL_EXPO` | unset | `https://expo-<token>.<preview-domain>` (optional) | Sofa (Phase 2) |
| `DATABASE_URL` | `...:5433/watch_club` (per-worktree DB) | `postgres://postgres:postgres@localhost:5432/watch_club` | `.env` |
| `E2E_DATABASE_URL` | `...:5433/<db>-test-e2e` | `postgres://postgres:postgres@localhost:5432/watch_club-test-e2e` | `.env` |
| `PORT` / `WEB_PORT` / `RCT_METRO_PORT` / `C4_PORT` | per-worktree hash ports | `4100` / `4101` / `4102` / `4106` | `.env` |
| `E2E_PORT` / `E2E_WEB_PORT` / `E2E_METRO_PORT` | per-worktree hash ports | `4107` / `4108` / `4109` | `.env` |
| `E2E_DEVICE` | `watchclub-<slug>` | `watchclub-sofa` | `.env` |
| `APP_URL` | `http://<slug>.localhost:<web_port>` | `${SOFA_PREVIEW_URL_WEB:-http://localhost:4101}` | `.env` |
| `RADARR_URL` / `SONARR_URL` / `SPORTARR_URL` / `CHAPTARR_URL` | unset (`http://localhost:4103..4106`) | `http://localhost:7878` / `:8989` / `:1867` / `:8789` | `.env` |
| `TMDB_API_TOKEN`, `HARDCOVER_API_TOKEN`, `ENCRYPTION_KEY` | set in local `.env` | injected by K8s `secretName` — **never written to `.env`** | K8s Secret |

**Critical `mise.toml` invariant:** `mise.toml` loads `.env` via `_.file = ".env"`, which overrides process env vars for any key present in `.env`. `scripts/workspace/setup.sh` writes **only** the non-secret keys above via atomic temp-file replacement (`mv`) so Kubernetes-injected secrets are never clobbered.

### 2. Mode Detection & Script Interfaces

Helper predicate used consistently across `scripts/dev/postgres.sh`, `scripts/catalog.sh`, and `scripts/e2e/start.sh`:

```bash
is_external_services() {
  [[ "${DEV_SERVICES:-}" == "external" || -n "${SOFA_WORKSPACE:-}" ]]
}
```

- **`package.json`:** `"dev:shared": "scripts/dev/postgres.sh"`.
- **`turbo.json`:** Add `"DEV_SERVICES"`, `"SOFA_WORKSPACE"`, and `"SOFA_PREVIEW_URL_*"` to `globalPassThroughEnv` (pass-through so per-workspace preview URLs never bust Turborepo caches, while satisfying Biome's `suspicious/noUndeclaredEnvVars`).
- **`scripts/dev/postgres.sh`:**
  - Docker mode: executes the existing `docker compose --file "$(git rev-parse --path-format=absolute --git-common-dir)/../docker-compose.dev.yml" up --detach --wait`.
  - External mode: requires `DATABASE_URL` and polls up to 30 s until Postgres accepts connections using `pg_isready -d "$DATABASE_URL"` (installed in Sofa's workspace image; falls back to Node `net.createConnection` against host/port parsed from `DATABASE_URL` when `pg_isready` is absent), exiting non-zero on timeout.
- **`scripts/catalog.sh [--reset]`:**
  - Extracts `restore_media()` (the existing `git lfs fetch` + `cp -c` / `cp --reflink=auto` loop into `$PWD/tmp/catalog`).
  - **Preserves directory inode:** replaces `rm -rf "$media"` with `mkdir -p "$media"` and `find "$media" -mindepth 1 -delete` so Kubernetes `subPath` bind mounts into the running `*arr` sidecars keep seeing restored clips (safe in Docker mode too).
  - Docker mode: unchanged (checks `watch_club_rs_*_snapshot` volumes, calls `restore_media`, restores `/config` via `compose run`, touches `.restored`, calls `compose up --detach`).
  - External mode: if `! -e "$restored"` (or `--reset`), runs `restore_media` and touches `$restored`; never calls `docker`. On `--reset`, prints a short notice that sidecar `/config` directories are managed externally.
- **`scripts/e2e/start.sh`:**
  - `sql()` accepts an optional target database name (defaulting to `postgres`) and constructs a **single** Postgres URI (`"${base_url}/${target_db}"`, replacing only the path segment of `E2E_DATABASE_URL`, never passing both a URI and `--dbname` to `psql`). Checks `command -v psql` first with a clear error if missing.
  - Replaces bare `shasum` with a portable helper (`shasum` if present, else `sha1sum`).
  - When `is_external_services` (or non-Darwin), starts only `e2e-server e2e-web` (omitting `e2e-expo`, which Linux web E2E never uses and would consume ~1 GB RAM).
- **`apps/server/src/bin/seed/catalog.rs` & `main.rs`:**
  - Each `CatalogSource` adds `url_env: &'static str` (`"RADARR_URL"`, `"SONARR_URL"`, `"SPORTARR_URL"`, `"CHAPTARR_URL"`), reading non-empty env override before falling back to `default_url`.
  - `seed/main.rs` keeps its existing `servarr::test_connection` graceful-skip behavior for unseeded `*arr` sidecars, and skips enqueueing `queue_media_imports` if a `queue_media_imports` job is already `available` or `executing` (idempotent repeated setup).
- **`apps/web/vite.config.ts`:**
  - `isRemotePreview = Boolean(process.env.SOFA_WORKSPACE) || Boolean(process.env.SOFA_PREVIEW_URL_WEB)`.
  - Sets `server.host = isRemotePreview ? true : undefined` (binds dual-stack `::` so Sofa's preview proxy reaches Vite over pod IP; remains `localhost` locally even when testing `DEV_SERVICES=external` on a laptop).
  - If `process.env.SOFA_PREVIEW_URL_WEB` is non-empty, parses `new URL(process.env.SOFA_PREVIEW_URL_WEB).hostname` (failing loudly on invalid URL) and sets `server.allowedHosts = [previewHost]`. Vite 8 still allows `localhost` and `.localhost` automatically for both HTTP and WebSocket upgrades.
  - Leaves `server.ws` unset (auto-negotiates `wss://` on 443 remotely and `ws://localhost:4101` for in-pod headless Chrome) and leaves `server.proxy['/api']` unchanged (preserving `x-forwarded-proto: https` for `SessionCookie`; note Phase 2's preview proxy must set, not append to, `x-forwarded-proto`).
- **`scripts/dev.mjs`:**
  - `COMPONENT_URLS` uses `process.env.SOFA_PREVIEW_URL_WEB || settings.APP_URL` for `web`, and `process.env.SOFA_PREVIEW_URL_EXPO || http://localhost:${settings.RCT_METRO_PORT}` for `expo`.

### 3. `scripts/workspace/setup.sh` Flow (Repeatable `setupCommand`)

```mermaid
sequenceDiagram
  participant SOFA as Sofa (prepare or workspace start)
  participant SETUP as scripts/workspace/setup.sh
  participant PG as Sidecar Postgres (:5432, max_connections=500)
  participant SEED as seed binary

  SOFA->>SETUP: run in /workspace/repos/watch_club (secrets + SOFA_PREVIEW_URL_* in env)
  SETUP->>SETUP: cd repo root; refuse unless DEV_SERVICES=external or SOFA_WORKSPACE set
  SETUP->>SETUP: write non-secret .env atomically (APP_URL, DEV_SERVICES=external, ports)
  SETUP->>SETUP: mise trust --quiet mise.toml && mise install
  SETUP->>SETUP: if .process-compose.sock exists and process-compose project state fails -> rm
  SETUP->>PG: mise exec -- pnpm dev:shared (wait for :5432 via pg_isready)
  SETUP->>SETUP: mise exec -- pnpm install --prefer-offline
  SETUP->>SETUP: mise exec -- turbo run generate:client generate:routes
  SETUP->>PG: mise exec -- sqlx database setup --source apps/server/migrations
  SETUP->>SETUP: mise exec -- pnpm catalog (Git LFS -> tmp/catalog/ in place)
  SETUP->>SETUP: mise exec -- cargo build --manifest-path apps/server/Cargo.toml --bins
  SETUP->>SEED: mise exec -- apps/server/target/debug/seed (admin + Sources + deduped import)
  SEED-->>SETUP: exit 0
```

**Why `POSTGRES_INITDB_ARGS: "-c max_connections=500"` (instead of `ALTER SYSTEM`):** `max_connections` is a `postmaster` GUC (`ALTER SYSTEM` has zero effect until Postgres restarts, and workspaces cannot restart sidecars). Verified empirically on `postgres:18.3-trixie`: `POSTGRES_INITDB_ARGS="-c max_connections=500"` boots Postgres with `SHOW max_connections = 500` on the very first cold start, with zero Sofa schema changes.

**Prepared-copy path invariant:** `seed/main.rs` stores absolute paths derived from `primary_worktree()` (`/workspace/repos/watch_club/tmp/catalog/...`) in Postgres. Because Sofa mounts every workspace and `sofa prepare` volume at `/workspace` (INF-57), cloned DB rows remain valid without re-seeding.

### 4. Canonical Watch Club Sofa Project YAML (INF-56 / INF-57 `ProjectConfigSchema`)

```yaml
name: watch_club
size: large
setupCommand: ./scripts/workspace/setup.sh
devCommand: mise exec -- process-compose up --use-uds
secretName: sofa-project-watch-club
repos:
  - name: watch_club
    url: https://github.com/nat-e/watch_club.git
    defaultBranch: rust
    access: branches
services:
  - name: db
    image: postgres:18.3-trixie
    variables:
      POSTGRES_PASSWORD: postgres
      POSTGRES_INITDB_ARGS: "-c max_connections=500"
    mounts:
      - path: /var/lib/postgresql/18/docker
        folder: services/db
      - path: /var/run/postgresql
  - name: radarr
    image: lscr.io/linuxserver/radarr:6.2.1
    variables:
      RADARR__AUTH__METHOD: External
    mounts:
      - path: /config
        folder: services/radarr
      - path: /media
        folder: repos/watch_club/tmp/catalog
      - path: /run
  - name: sonarr
    image: lscr.io/linuxserver/sonarr:4.0.19
    variables:
      SONARR__AUTH__METHOD: External
    mounts:
      - path: /config
        folder: services/sonarr
      - path: /media
        folder: repos/watch_club/tmp/catalog
      - path: /run
  - name: sportarr
    image: sportarr/sportarr:4.1.12.1122
    mounts:
      - path: /config
        folder: services/sportarr
      - path: /media
        folder: repos/watch_club/tmp/catalog
  - name: chaptarr
    image: chaptarr/chaptarr:0.9.1000
    variables:
      CHAPTARR__AUTH__METHOD: External
    mounts:
      - path: /config
        folder: services/chaptarr
      - path: /media
        folder: repos/watch_club/tmp/catalog
previews:
  - name: web
    port: 4101
  - name: expo
    port: 4102
```

*Note:* The Kubernetes Secret `sofa-project-watch-club` provides `TMDB_API_TOKEN`, `HARDCOVER_API_TOKEN`, and optional `ENCRYPTION_KEY` (also attached during Phase 2 `sofa prepare`). Omitting `folder` on `/var/run/postgresql` and `/run` uses INF-57's pod-local `00755` UID-1000 `emptyDir` mounts.

## Key Decisions & Assumed Defaults

**Decisions:**
- **Explicit `DEV_SERVICES=external` flag in `.env` (plus `SOFA_WORKSPACE` fallback) rather than checking `command -v docker`:** Avoids silent misbehavior on a Mac where Docker isn't running, works during `sofa prepare`, and keeps Watch Club's public repo generic and locally testable.
- **`POSTGRES_INITDB_ARGS: "-c max_connections=500"` over `ALTER SYSTEM` or adding `Service.args` to Sofa:** Works on the very first cold start of `postgres:18.3-trixie` (`SHOW max_connections = 500`), needs zero Postgres restart, and adds zero schema surface to Sofa.
- **In-place `find "$media" -mindepth 1 -delete` in `scripts/catalog.sh` over `rm -rf "$media"`:** Preserves the `tmp/catalog` directory inode so Kubernetes `subPath` bind mounts into running `*arr` sidecars always see restored clips.
- **`devCommand: mise exec -- process-compose up --use-uds`:** Runs the interactive TUI in Sofa's second tmux tab while binding `.process-compose.sock`, so Pi's `pnpm dev on expo`, `process-compose process logs`, and `pnpm test:e2e` work identically to local Mac worktrees.
- **Scope `server.host = true` in `apps/web/vite.config.ts` to `SOFA_WORKSPACE || SOFA_PREVIEW_URL_WEB` and allow only `SOFA_PREVIEW_URL_WEB`'s exact hostname:** Avoids binding all interfaces during local laptop testing, auto-negotiates `wss://` externally and `ws://localhost:4101` locally, and prevents DNS-rebinding exposure from `allowedHosts: true`.
- **Keep `*arr` `/config` snapshots out of Git and out of live-pod overwrites:** Avoids corrupting open SQLite DBs in sidecars; `seed` gracefully skips unseeded `*arr` apps while creating `admin` and all 4 Filesystem Sources.

**Assumed defaults:**
- **`scripts/workspace/setup.sh` runs `mise exec -- cargo build --manifest-path apps/server/Cargo.toml --bins`:** Pre-warms `target/debug/{watch_club,seed}` during `sofa prepare` and adds ~0.4 s when unchanged on a prepared copy (INF-50).
- **`watch_club` project YAML declares both `web` (`4101`) and `expo` (`4102`) previews upfront:** Ready for Phase 2 previews and Test 6 without editing the project config twice.

## Acceptance Criteria (Test Gate)

- [ ] **Safety guard & no-Docker idempotent setup:** Running `./scripts/workspace/setup.sh` without `DEV_SERVICES=external` or `SOFA_WORKSPACE` exits non-zero without touching `.env`. With `docker` absent from `PATH`, `DEV_SERVICES=external`, dummy `TMDB_API_TOKEN`/`HARDCOVER_API_TOKEN` in env, and Postgres 18 (`POSTGRES_INITDB_ARGS="-c max_connections=500"`) on `localhost:5432`, running `./scripts/workspace/setup.sh` twice in a row succeeds both times: `SHOW max_connections` returns `500`, first run creates `.env` (without secret keys), installs deps, generates client/routes, migrates `watch_club`, restores `tmp/catalog/`, builds `watch_club` & `seed`, and seeds `admin`, 4 Filesystem Sources, and 1 `queue_media_imports` job; second run finishes quickly with zero duplicate users, sources, or `queue_media_imports` jobs.
- [ ] **Secrets preserved through `mise`:** With `TMDB_API_TOKEN` and `HARDCOVER_API_TOKEN` in the process env, `mise exec -- env` after `./scripts/workspace/setup.sh` retains both values intact and `.env` contains neither key.
- [ ] **Dev stack & stale socket recovery without Docker:** Leaving a dead `.process-compose.sock` on disk and re-running `./scripts/workspace/setup.sh` removes it (while leaving a live socket untouched); `mise exec -- process-compose up --use-uds` brings `database`, `generate`, `server` (`:4100`), and `web` (`:4101`) to `Ready` with zero `docker` calls; `pnpm dev` and `process-compose process logs server -n 20` work over `.process-compose.sock`.
- [ ] **Preview host, WebSockets & HTTPS cookies:** With `SOFA_PREVIEW_URL_WEB=https://web-testtoken.preview.example`, Vite binds `::` on `:4101`, accepts HTTP and WebSocket upgrades for `Host: web-testtoken.preview.example` and `Host: localhost:4101`, rejects `Host: evil.example` with `403`, fails loudly on an invalid `SOFA_PREVIEW_URL_WEB`, forwards `/api` with `x-forwarded-proto: https` intact (producing a `Secure` session cookie on login), and `pnpm dev` prints the preview URL.
- [ ] **Seed `*arr` URL overrides:** With `mise exec -- env RADARR_URL=http://localhost:7878 ...` pointing at live `*arr` instances with snapshot API keys, `seed` adds those Sources; with unseeded `*arr` instances, `seed` logs a warning and exits `0` after creating `admin` and all 4 Filesystem Sources.
- [ ] **Catalog inode preservation & web E2E without Docker:** `pnpm catalog` and `pnpm catalog:reset` succeed in external mode without `docker` AND keep the exact same directory inode on `tmp/catalog`; `pnpm test:e2e --target web` creates its template DB via single-URI `psql`, skips `e2e-expo`, and passes against the external-services stack.
- [ ] **Local Mac worktree regression & CI checks:** On macOS without `DEV_SERVICES` or `SOFA_WORKSPACE`, `pnpm dev:shared`, `pnpm dev`, `pnpm catalog`, `pnpm --filter server seed`, `pnpm check` (Biome incl. `noUndeclaredEnvVars`), and `pnpm test` pass cleanly with zero behavioral regression.
- [ ] **Sofa project YAML validation:** `parseProjectYaml()` from `nat-e/sofa`'s `packages/contract` (with INF-57's nullable `ServiceMount.folder`) accepts the canonical Watch Club YAML in Section 4 with zero validation errors.

**High-risk areas (human diff check required):** `.env` secret non-clobbering under `mise`, `tmp/catalog` inode preservation in `scripts/catalog.sh`, `apps/web/vite.config.ts` `allowedHosts` / `host` scoping, and zero behavioral change to local Mac Docker Compose worktrees.
