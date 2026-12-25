# Show remote workspaces in the Alt+s picker

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-62](https://linear.app/kotor/issue/INF-62/show-remote-workspaces-in-the-alt-s-picker)

## Goal & Outcome

Local tmux sessions and remote Sofa workspaces appear together in one `Alt+s` picker, sharing the same urgency order and status icons. The picker opens as fast as today even with no network, because `sofa ls --tsv` reads a local cache and refreshes it in the background while `agent-tmux`'s existing 2-second poll hot-reloads any updates. Selecting a remote workspace attaches via `sofa attach` (switching straight to an already-open local `☁` wrapper even offline), and `Ctrl+d` puts a remote workspace to sleep via `sofa sleep` rather than removing it.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`, `apps/cli` only):**
  - Local offline cache module (`apps/cli/src/cache.ts`) under `${XDG_CACHE_HOME:-~/.cache}/sofa/<sha256(apiUrl).slice(0,12)>/` (`0700` dir, `0600` atomic `tmp` + `rename` JSON files namespaced per `apiUrl`) with token-checked `.lock` files separate from `.checked` cooldown stamps and detached background refresh (`sofa _refresh-cache <workspaces|status>`, hidden from `sofa --help`).
  - Cache-first `sofa ls --tsv` (never waits for network, strips all ASCII control chars `[\x00-\x1f\x7f]` including ANSI/OSC escapes, 0 bytes on cold cache), explicit rejection of conflicting `--tsv --json`, live fetch on `--tsv --all` / `--live`, cache warming on live `ls`/`new`/`rm`/`sleep`, and fixing `apps/cli/src/main.ts` so empty output writes 0 bytes instead of `\n`.
  - Cache-first `sofa status [--json] [--live]` (instant cached output with `Cached:` timestamp + background refresh when warm; live fetch + cache write on cold cache or `--live`).
  - `sofa sleep <workspace> [--json]` calling `POST /v1/workspaces/:idOrName/sleep` (encapsulating status-aware `404` -> `GET` fallback inside `apps/cli/src/api.ts`), updating the cached workspace on `200`, and gracefully reporting Phase 1 unavailability.
  - Small improvement to INF-58's `sofa attach <name>`: check for an existing local tmux wrapper `=☁ <name>` (or `=☁ <name> (ssh)` for `--ssh`) **before** calling `GET /v1/workspaces/<name>` so switching back to a live mosh wrapper works even when offline.
- **In scope (`chezmoi`, `dot_local/bin/executable_agent-tmux` only):**
  - Fetch remote workspaces via `sofa ls --tsv` (500 ms timeout; silently skipped if `sofa` is missing, unconfigured, or errors so local sessions never depend on `sofa`).
  - Hide local `☁ ` wrapper sessions (`session in tmux_sessions and session.startswith("☁ ")`) from `sesh` output so each remote workspace appears once.
  - Merge local sessions and remote workspaces into one urgency-sorted list using identical icons and 3-cell prefix alignment (stripping all control chars `ord(c) < 32 or ord(c) == 127` on untrusted remote fields), keeping remote workspaces visible even if `sesh` returns non-zero.
  - Dispatch `sofa:<name>` selection (`Enter`) to `sofa attach -- <name>` and `Ctrl+d` to non-blocking `bg-transform` calling `sofa sleep -- <name>` (never `sofa rm`, never `tmux kill-session`), surfacing errors cleanly inside `fzf`'s header across zsh, local tmux, and `☁` wrappers.
- **Out of scope:**
  - Control-plane (`apps/api`), `packages/contract`, and `klabs` changes (none required; `POST /v1/workspaces/:id/sleep` ships in Phase 2).
  - `dot_tmux.conf` and `dot_zshrc` changes (INF-58 already wires `M-s` in both local tmux and `sofa-remote` to `~/.local/bin/agent-tmux pick`).
  - Adding a new `Alt+s` filter keybinding for remote-only workspaces.

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph mac [Mac]
    AT["agent-tmux (Python 3)\nAlt+s picker · Ctrl+d bg-transform · 2s poll"]
    SESH["sesh + local tmux\n(☁ wrappers hidden)"]
    CLI["sofa CLI (apps/cli)\nls --tsv · status · attach · sleep"]
    CACHE[("${XDG_CACHE_HOME:-~/.cache}/sofa/&lt;hash&gt;/\nworkspaces.json · status.json\n*.lock (in-flight) · *.checked (cooldown)")]
    BG["sofa _refresh-cache\n(detached, stdio: ignore)"]
  end

  subgraph klabs [klabs via Tailscale]
    API["sofa-api (:8081)\n/v1/workspaces · /v1/status"]
  end

  AT -->|"local sessions"| SESH
  AT -->|"sofa ls --tsv (cache-first)"| CLI
  AT -->|"Enter: sofa attach / Ctrl+d: sofa sleep"| CLI
  CLI -->|"read / warm"| CACHE
  CLI -.->|"debounced spawn"| BG
  BG -->|"GET (5s timeout)"| API
  BG -->|"atomic rename"| CACHE
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `sofa/apps/cli/src/cache.ts` | Per-`apiUrl` hashed XDG cache paths, atomic JSON read/write (`0600`), workspace upsert/remove by `id`, token-checked in-flight `.lock` + separate `.checked` cooldown stamp, injectable detached `_refresh-cache` spawner | Block caller stdout/stderr pipes; erase last-known cache on offline failure; let dev `SOFA_API_URL` clobber prod cache |
| `sofa/apps/cli/src/workspaces.ts` | Urgency-sorted TSV formatting (stripping all control chars `[\x00-\x1f\x7f]`), cache-first `ls --tsv`, cache warming on live `ls`/`new`/`rm`/`sleep` | Leak cache or lock mechanics into `agent-tmux` |
| `sofa/apps/cli/src/cli.ts`, `api.ts`, `config.ts`, `main.ts` | `sleep` (`404` -> `GET` fallback encapsulated in `api.ts`) and hidden `_refresh-cache` dispatch, `--live` flag, `cacheDir()`, 0-byte empty stdout | Wait on network in default `ls --tsv` or warm `status`; touch real `$HOME` or spawn Vitest workers during tests |
| `chezmoi/dot_local/bin/executable_agent-tmux` | Unified local+remote `fzf` picker, `☁ ` wrapper deduplication, control-char stripping, urgency merge, `sofa attach --` / `sofa sleep --` dispatch | Know about HTTP, JSON, pods, Tailscale, tokens, or cache files; break when `sofa` or `sesh` fails |

**Dependency direction:** `agent-tmux` invokes the `sofa` binary over plain argv + TSV only. All HTTP, JSON, auth, caching, and lock complexity stays inside `apps/cli`.

## Data Model & Interfaces

### 1. Local Cache & Background Refresh (`apps/cli/src/cache.ts`)

Cache dir: `join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'sofa', sha256(apiUrl).slice(0, 12))` (mode `0700`, isolating local dev `SOFA_API_URL` from production).

| File | Mode | Purpose / Schema |
| --- | --- | --- |
| `workspaces.json` | `0600` | `{ apiUrl: string, fetchedAt: ISO8601, workspaces: Workspace[] }` (non-archived only) |
| `status.json` | `0600` | `{ apiUrl: string, fetchedAt: ISO8601, status: StatusResponse }` |
| `<target>.checked` | `0600` | Atomically renamed empty stamp file whose `mtimeMs` records the last refresh finish (5 s cooldown) |
| `<target>.lock` | `0600` | Exists **only** while a refresh is in flight: `{ token: string, pid: number \| null, startedAt: number }` |

- **Atomic writes:** write to `<name>.<pid>.<rand>.tmp` (`0600`), then `rename` over target. On read, validate with Zod and require `cached.apiUrl === apiUrl` (degrading cleanly to cache miss on corrupt/mismatched data).
- **Race-free lock & cooldown (`REFRESH_COOLDOWN_MS = 5_000`, `STALE_LOCK_MS = 15_000`):**
  1. Stat `<target>.checked`: if `now - mtimeMs < 5_000`, skip.
  2. Check `<target>.lock`: if present, treat empty/corrupt lock `< 1_000 ms` old as active; if `now - startedAt < 15_000` and (`pid === null ? now - startedAt < 5_000 : isPidAlive(pid)`), skip. Otherwise unlink stale lock once.
  3. Claim atomically with `open(lockPath, 'wx', 0o600)` writing `{ token: randomUUID(), pid: null, startedAt: now }`; on `EEXIST` skip.
  4. Spawn detached self (`buildSelfSpawnArgs(['_refresh-cache', target, key, token])` — explicitly distinguishing Bun-compiled `/$bunfs/` binaries from Node script paths, and injectable in Vitest so unit tests never spawn detached workers!) with `{ detached: true, stdio: 'ignore' }` and `child.unref()`. If `spawn()` throws, immediately unlink the lock (if `token` matches).
  5. `sofa _refresh-cache <workspaces|status> <key> <token>`, where `key` is the 12-character hash that names the API's cache directory, exits without changing anything unless the lock has its `token`. If `loadApiUrl()` now gives another API, it only releases the lock. Otherwise it wraps everything in `try/finally`: records `cacheMtimeBefore = stat(cachePath)?.mtimeMs`, updates lock `pid`, fetches live (5 s timeout), and on `200` atomically writes the cache **only if** `stat(cachePath)?.mtimeMs === cacheMtimeBefore` (preventing an older in-flight refresh from overwriting a fresher `new`/`rm`/`sleep` write) **and** the lock still has its `token`. In `finally`, if the lock still has its `token`: atomically touches `<target>.checked`, and unlinks `<target>.lock`. Exits `0`.

### 2. CLI Commands (`apps/cli`)

- Reject conflicting `--tsv` and `--json` on `sofa ls` with `CliError`.
- Omit `_refresh-cache` from `sofa --help`.

| Command | Behavior |
| --- | --- |
| `sofa ls --tsv` (default, `!all && !live`) | **Never waits for network.** Reads `workspaces.json` (0 bytes on miss), triggers debounced background refresh, prints urgency-sorted 7-column TSV (`name\tproject\tkind\tstate\tagentState\twaitingFor\tbranch`; strips all ASCII control chars `[\x00-\x1f\x7f]`, including `\x1b` ANSI/OSC escapes). |
| `sofa ls --tsv --all` or `--live` | Fetches live `GET /v1/workspaces` (since cache excludes `archived`); when `!all`, warms `workspaces.json`. |
| `sofa ls [--all] [--json] [--live]` | Fetches live `GET /v1/workspaces`; when `!all`, writes fresh response to `workspaces.json`. |
| `sofa status [--json] [--live]` | When `!live` and `status.json` matches `apiUrl`: triggers debounced background refresh and prints cached status immediately with `Cached: <ISO timestamp>` (text) or `{ ...status, cached: true, fetchedAt }` (`--json`). On cold cache or `--live`: fetches live `GET /v1/status`, updates `status.json`, and prints live output. |
| `sofa sleep <workspace> [--json]` | Encapsulated in `api.ts` (with `.`/`..` segment guard): calls `POST /v1/workspaces/${encodeURIComponent(workspace)}/sleep` (parsing `200` with `WorkspaceSchema`). On `200`: updates cache via `workspacesCache.upsert`, prints `"Sleeping workspace <name>"` (or JSON). On `405`/`501`, or `404` where a follow-up `GET /v1/workspaces/<workspace>` returns `200`: throws `CliError("Sleep is not supported by this Sofa server yet")` (propagating network/5xx errors from the follow-up `GET` honestly). Never calls `DELETE`. |
| `sofa new` / `sofa rm` | On success, updates `workspaces.json` in place if present: `workspacesCache.upsert(workspace)` (ignoring/removing if `state === 'archived'`) on `new`/`sleep`, and `workspacesCache.remove(workspace.id)` (matching by `workspace.id`, not raw CLI arg) on `rm`. |
| `sofa attach [--ssh] <name>` | When `workspace` is explicitly passed, checks for an existing local tmux wrapper `=☁ <name>` (or `=☁ <name> (ssh)`) and switches/attaches **first** before hitting `GET /v1/workspaces/<name>` (so re-entering an open mosh session works offline!). |

**`sofa ls --tsv` urgency sort order** (every bucket `0..5` tie-broken by `lastActiveAt DESC`):
0. `state === 'failed'` or (`state === 'running'` and `agentState` in `['waiting', 'error']`)
1. `state === 'running'` and `agentState === 'done'`
2. `state === 'running'` and `agentState === 'working'`
3. `state === 'running'` and `agentState === 'background'`
4. `state === 'running'` and `agentState === 'idle'`
5. Non-running in fixed order `starting` < `queued` < `sleeping` < `asleep` < `proposed` (any unknown future state falls back after `proposed`).

### 3. `agent-tmux` Picker Contract (`chezmoi/dot_local/bin/executable_agent-tmux`)

- **Remote list ingestion (`list_remote_workspaces()`):**
  - Calls `run("sofa", "ls", "--tsv", timeout=0.5)`. Missing binary, timeout, or non-zero exit returns `[]`.
  - Splits lines with `line.rstrip("\r\n").split("\t")` (never `.strip()`, which would drop empty trailing `\t\t` fields on 0-repo workspaces!); skips lines with `len(parts) < 7` or empty `name`, ignoring any future columns beyond index `6`.
  - Strips all ASCII control chars (`ord(c) < 32 or ord(c) == 127`) from every remote string field before rendering into `fzf --ansi`.
  - Included when `prompt_flags()` is `[]` (`⚡  ` all) or `["-t"]` (`🪟  ` tmux); omitted in `["-c"]` (`⚙️  ` configs) and `["-z"]` (`📁  ` zoxide).
  - If `sesh list` returns non-zero (e.g., outside tmux with no local server), treat local list as `[]` rather than returning `""` so remote workspaces still display.
- **Wrapper deduplication:** build `tmux_sessions` from local tmux and skip any `sesh` row where `session in tmux_sessions and session.startswith("☁ ")` (hiding both `☁ <name>` and `☁ <name> (ssh)` without touching non-tmux entries).
- **Unified urgency & icons (6 buckets `0..5`, fallback bucket `4` for unknown future remote states):**

| Bucket | 3-cell prefix | Local `sesh` entries | Remote `sofa ls --tsv` entries |
| --- | --- | --- | --- |
| `0` | `✋ ` | `waiting`, `failed` | `state == "failed"`, or `state == "running"` with `agentState in {"waiting", "error"}` |
| `1` | `✅ ` | `done` | `state == "running"` and `agentState == "done"` |
| `2` | `●  ` | `working` | `state == "running"` and `agentState == "working"` |
| `3` | `⏳ ` | `background` | `state == "running"` and `agentState == "background"` |
| `4` | `   ` | Idle local tmux sessions (`session in tmux_sessions`) | `state == "running"` with `agentState == "idle"`, plus `starting`, `queued`, `sleeping`, `asleep`, `proposed`, or unknown future states |
| `5` | `   ` | `sesh` configs and zoxide directories | — |

- **Remote row format** (`--delimiter "\t" --with-nth 2.. --accept-nth 1 --track --id-nth 1 --ansi`):
  - Field 1 (ID): `sofa:<name>`.
  - Field 2 (display): `<prefix>\x1b[35m☁\x1b[39m <name>  \x1b[2m<meta>\x1b[0m` where `<meta>` is `<project>` plus:
    - ` · \x1b[22;31mfailed\x1b[39;2m` when `state == "failed"` (closes dim so red renders crisp),
    - ` · <state>` when `state != "running"` (`asleep`, `queued`, `starting`, `sleeping`, `proposed`),
    - ` · \x1b[22;31merror\x1b[39;2m` when `state == "running" and agentState == "error"`,
    - ` · <waitingFor>` (clipped to 60 chars) when `state == "running" and agentState == "waiting" and waitingFor`.
- **Actions & keybinds:**
  - Base header: `^a all ^t tmux ^g configs ^x zoxide ^d kill/sleep`.
  - **`Enter` (`pick()`):** if `session.startswith("sofa:")`: extract `name = session.removeprefix("sofa:")` (guarding empty `name`):
    - Outside `$TMUX`: `subprocess.run(["sofa", "attach", "--", name])` inheriting stdio.
    - Inside `$TMUX`: run via `run("sofa", "attach", "--", name, timeout=10)` (catching `(OSError, subprocess.TimeoutExpired)` so `run-shell` never dumps a traceback; on failure surface stderr/timeout via `tmux display-message`).
  - **`Ctrl+d` (`bg-transform({self_cmd} close-action {1} {q})` or `bg-transform({self_cmd} close-session {1})`):**
    - Handles `target.startswith("sofa:")` **before** `close()`'s `target = "=" + ...` line (guarding empty `name`).
    - For `sofa:<name>`: calls `run("sofa", "sleep", "--", name, timeout=6)` asynchronously via `fzf`'s `bg-transform` (never freezing `fzf` when offline!). On success emits `change-header(<base header>)+reload-sync(<list_cmd>)`; on error/timeout emits `change-header(<base header> · <first line of error>)` (working identically in zsh, local tmux, and `☁` wrappers where `status off` hides tmux messages!). Never calls `sofa rm` or `tmux kill-session`.
    - For local tmux/Worktrunk entries: runs existing local `close()` behavior and emits `reload-sync(<list_cmd>)`.

## Key Decisions & Assumed Defaults

**Decisions:**
- **Separate token-checked `.lock` (in-flight only) from `.checked` cooldown stamp + per-`apiUrl` hashed cache dir:** Eliminates concurrent lock-unlink races, stale-lock clobbering, and local dev `SOFA_API_URL` overwriting the Mac's production `Alt+s` cache.
- **Strip all ASCII control characters (`[\x00-\x1f\x7f]`) in both `sofa ls --tsv` and `agent-tmux`:** Blocks ANSI/OSC 52 terminal escape injection from untrusted workspace pods into `fzf --ansi`.
- **`fzf` `bg-transform` on `Ctrl+d`:** Keeps `Alt+s` responsive when offline and shows sleep errors consistently in zsh, local tmux, and `☁` sessions without flicker.
- **Check existing local `=☁ <name>` wrapper first in `sofa attach <name>`:** Lets `Alt+s` switch back into a live mosh wrapper instantaneously even while offline.
- **6 urgency buckets placing idle/non-running remote workspaces above zoxide directories:** Keeps remote workspaces visible alongside local tmux sessions.

**Assumed defaults:**
- **No dedicated `Ctrl+r` remote-only filter in `Alt+s`:** Remote workspaces appear in `^a` and `^t`; fuzzy-typing `☁` or a project name filters to remotes.
- **Cold-cache `sofa status` fetches live once:** Subsequent runs are cache-first with `Cached: <ISO>` and `--live` forces live.
- **Purple/mauve ANSI (`\x1b[35m`) for `☁`:** Visually separates remote workspaces from blue local tmux sessions and cyan zoxide folders.

## Acceptance Criteria (Test Gate)

**`nat-e/sofa` automated checks & tests (`pnpm check` & `pnpm test`, all tests isolated with temp `XDG_CACHE_HOME` and injected refresh spawner):**
- [ ] **Cache, locking & isolation (`apps/cli/src/cache.test.ts`):** per-`apiUrl` hashed dirs isolate different `apiUrl`s; atomic write creates `0600` files in `0700` dir; corrupted JSON or mismatched `apiUrl` degrades cleanly; `.lock` + `.checked` prevent concurrent duplicate spawns and never unlink another holder's token; failed `spawn()` unlinks lock immediately; dead-PID lock is reclaimed; `_refresh-cache` preserves existing cache on error, avoids overwriting a newer cache write (`mtimeMs` guard), and releases lock even if `loadApiUrl()` throws.
- [ ] **`sofa ls --tsv`, `sofa status`, `sofa sleep`, `sofa attach` (`apps/cli/src/*.test.ts`):**
  - `sofa ls --tsv` strips all ASCII control chars (incl. `\x1b]52;...`), writes 0 bytes when cold, rejects `--tsv --json`, fetches live on `--tsv --all` / `--live`, and sorts all 6 urgency tiers with `lastActiveAt DESC`.
  - `sofa new`/`rm`/`sleep` update cache in place (`rm` by `workspace.id`, `upsert` ignores `archived`).
  - `sofa status` serves cached output with `Cached:` when warm, fetches live when cold or `--live`, preserves cache offline.
  - `sofa sleep` calls `POST /v1/workspaces/:name/sleep` (never `DELETE`), handles `404` -> `GET` fallback cleanly (propagating `GET` network/5xx errors), and reports Phase 1 unsupported vs not-found.
  - `sofa attach <name>` switches to existing local `=☁ <name>` wrapper without calling the API.
- [ ] **Real detached-spawn non-blocking test:** running `sofa ls --tsv` via `execFile` against a deliberately stalled mock HTTP server returns cached TSV and closes stdout immediately without waiting for the stalled `_refresh-cache` request.

**`chezmoi` direct verification & live Mac checks (`chezmoi status` + `chezmoi apply`, no test files in `chezmoi`):**
- [ ] **Direct script checks (mocked `PATH`):** `agent-tmux picker-list` merges local tmux sessions and TSV rows (including 0-repo `...\t\t` trailing tabs and `waitingFor` containing `\x1b` escapes stripped cleanly) in exact urgency order, hides `☁ <name>` and `☁ <name> (ssh)` local wrappers, keeps remotes when `sesh` fails, omits remotes in `⚙️`/`📁`, works identically with `sofa` absent from `PATH`, and `close-session sofa:<name>` calls `sofa sleep -- <name>` (never `sofa rm`, never `=sofa:<name>`).
- [ ] **Live Mac verification (online & offline):**
  - `Alt+s` inside local tmux, inside a `☁ <name>` workspace, and outside tmux (zsh) shows local sessions and remote workspaces once each with matching icons/order; selecting `sofa:<name>` attaches via `sofa attach` (and switches back to an open `☁ <name>` wrapper even offline).
  - With Wi-Fi/Tailscale disconnected, `Alt+s` opens instantaneously showing the last-known remote workspaces, and `sofa status` returns cached status immediately.
  - Pressing `Ctrl+d` on a remote workspace in Phase 1 surfaces the unsupported message in `fzf`'s header without freezing the picker or deleting the workspace; pressing `Ctrl+d` on a local tmux session kills it as before.

**High-risk areas (human diff check required):** ANSI/control-char stripping in `sofa ls --tsv` & `agent-tmux`, and verifying `Ctrl+d` can never invoke `sofa rm`.
