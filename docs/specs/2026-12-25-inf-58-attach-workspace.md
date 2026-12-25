# Attach to a workspace as if it were local

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-58](https://linear.app/kotor/issue/INF-58/attach-to-a-workspace-as-if-it-were-local)

## Goal & Outcome

`sofa attach` opens a running workspace's tmux session from the Mac over Tailscale with mosh, preserving Nathan's Catppuccin Mocha theme, Ghostty panel colours, clipboard copy, Shift+Enter, tab keys, and `Alt+s` escape hatch so it looks and feels like a local session. `sofa attach --ssh` connects over SSH to the same tmux session for images and OSC 8 hidden links, while the gateway stays strictly non-root with zero cluster RBAC and no interactive shell.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Contract & Control Plane (`packages/contract`, `apps/api`):** nullable `Workspace.sshHostPublicKey` column + Prisma 8 migration, `POST /internal/report` accepting `sshHostPublicKey`, `WorkspaceCluster.getPod()`, `GET /v1/workspaces/:idOrName/connect` returning the live pod IP and pinned host key, and injecting `SOFA_GATEWAY_SSH_PUBLIC_KEY` + container port `2222` into workspace pods.
  - **Gateway SSH/mosh runtime (`apps/gateway`, `images/gateway`):** single-spawn compiled TypeScript helper (`apps/gateway`, zero resident memory during sessions) paired with thin POSIX `sh` `exec` shims inside non-root UID `1000` `ghcr.io/nat-e/sofa-gateway` (`debian:trixie-slim`, OpenSSH `sshd` on `127.0.0.1:2222`, `mosh-server` on `127.0.0.1:60000-61000`, `ForceCommand` allowlisting only workspace attach), plus CI build, live loopback `--read-only` SSH smoke test, and GHCR publish.
  - **Workspace pod SSH & terminal parity (`packages/pod`, `images/workspace`):** non-root `openssh-server` on `:2222` started by `boot.ts` with an ephemeral Ed25519 host key in baked `/var/lib/sofa-sshd` (`1000:1000`, `0700`) and `ForceCommand /usr/local/bin/tmux new-session -A -s main`, `zsh` as `sofa`'s login shell, `ncurses-term`, and `tmux` built with `--enable-images --enable-utf8proc` (commit `ce276a1d`, replacing stock Debian `tmux`).
  - **CLI (`apps/cli`):** `sofa attach [--ssh] [workspace]` (`fzf` picker when omitted, wait loop for `queued`/`starting`, atomic local tmux wrapper session `☁ <name>` / `☁ <name> (ssh)` with per-session key pass-through, and internal `sofa _connect` reconnect/sleep-wake prompt).
- **In scope (`nat-e/klabs`):**
  - Add the `ssh` container (`ghcr.io/nat-e/sofa-gateway`), dedicated `SopsSecret` `sofa-gateway-ssh.yaml`, and `ConfigMap/sofa-gateway-ssh` to `Deployment/sofa-gateway` (same pod as INF-54's `tailscale` container, `restricted` PSS, zero RBAC), exclude `ghcr.io/nat-e/sofa-gateway` in `renovate.json`, and add `SOFA_GATEWAY_SSH_PUBLIC_KEY` env on `Deployment/sofa-api`.
  - Update `CiliumNetworkPolicy/sofa-gateway` (egress to `sofa-workspaces` pods carrying `sofa.k-labs.io/workspace-id` TCP `2222`) and `CiliumNetworkPolicy/sofa-workspaces` (ingress from `sofa/sofa-gateway` TCP `2222`).
  - Update `k8s/tailnet-policy.json` (`grants` + `tests`) to allow Nathan's devices -> `tag:sofa-gateway` on `tcp:2222` and `udp:60000-61000`.
- **In scope (`chezmoi`):**
  - `dot_tmux.conf`: `SOFA_WORKSPACE`-guarded mosh/SSH settings (Ghostty Catppuccin Mocha `window-style` + `pane-colours[0..15]`, `Ms` clipboard `terminal-overrides`, `RGB`/`hyperlinks`/`extkeys` for `xterm-256color`, plus `kittygraphics` for `tmux-256color`, `@catppuccin_session_icon`/`@catppuccin_session_text` placed **before** Catppuccin plugin load, `M-q` pod fallback, skipping `tmux-resurrect`/`tmux-continuum`) and Mac-side `sofa-remote` key-table (`M-s`) + `client-session-changed` reset hook.
  - `dot_zprofile.tmpl`, `dot_zshrc`, and `dot_zsh_aliases.zsh`: guard Homebrew, `antidote` (all 3 lines), `eza`/`bat` aliases, `mise`, `starship`, `zoxide`, `fzf`, and `atuin` when absent so `zsh` starts cleanly in pods.
- **Out of scope:**
  - `agent-tmux` unified `Alt+s` picker, `Ctrl+d` remote sleep, and local offline cache (INF-62).
  - Sleep/wake backend (`POST /v1/workspaces/:id/wake`, Phase 2; INF-58's CLI reconnect prompt handles `asleep`/`sleeping` gracefully once present).
  - Model subscription logins (INF-59), GitHub App tokens (INF-60), crash reconciler (INF-63), and `sofa sync` (Phase 2).

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph mac [Mac — Ghostty]
    WRAP["Local tmux: ☁ &lt;name&gt;\nstatus off · prefix None\nkey-table sofa-remote (M-s only)\nmouse off"]
    CLI["sofa _connect\n(mosh default / ssh --ssh)"]
    WRAP --> CLI
  end

  subgraph klabs ["klabs — klabs-kflix-2770800"]
    subgraph ns_sofa ["Namespace: sofa (restricted PSS)"]
      subgraph gw ["Pod: sofa-gateway (zero K8s RBAC)"]
        TS["tailscale (TS_USERSPACE=true)\n443 -> API · 2222/UDP -> 127.0.0.1"]
        SSH["ssh (UID 1000, readOnlyRootFS, 256Mi)\nsshd 127.0.0.1:2222 + mosh-server\nForceCommand -> parse+resolve -> exec"]
        TS -->|"127.0.0.1 TCP 2222\n+ UDP 60000-61000"| SSH
      end
      API["sofa-api (:8081/:8082)\nGET /v1/workspaces/:id/connect"]
    end

    subgraph ns_ws ["Namespace: sofa-workspaces (restricted PSS, hostUsers: false)"]
      POD["Pod: ws-&lt;id&gt;\nboot.ts -> sshd :2222 (/var/lib/sofa-sshd)\nForceCommand -> tmux main (Pi, dev)"]
    end
  end

  CLI -->|"Tailscale TCP 2222 + UDP 60000-61000\n(Nathan's key)"| TS
  SSH -->|"HTTP :8081\nresolve podIp + hostKey"| API
  SSH -->|"Cilium TCP 2222\n(gateway key + pinned hostKey)"| POD
  POD -->|"POST :8082/internal/report\n(ready + sshHostPublicKey)"| API
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `sofa/packages/contract` | `SshEd25519PublicKeySchema`, `WorkspaceConnectResponseSchema`, optional `sshHostPublicKey` on `WorkspaceReportSchema` | Import Node/HTTP/Prisma/K8s code |
| `sofa/apps/api` | Storing/clearing `Workspace.sshHostPublicKey`, live `getPod()`, `GET /v1/workspaces/:idOrName/connect`, injecting `SOFA_GATEWAY_SSH_PUBLIC_KEY` | Return private keys or grant K8s RBAC to the gateway |
| `sofa/apps/gateway` & `images/gateway` | Parsing `$SSH_ORIGINAL_COMMAND`, resolving connect targets via `:8081` before starting `mosh-server`, strict host-key verified SSH hop to pod `:2222` | Hold K8s RBAC, database creds, or `ts-oauth-secret`; grant a shell or port forwarding |
| `sofa/packages/pod` & `images/workspace` | Non-root pod `sshd :2222` in `/var/lib/sofa-sshd` (`0700`), ephemeral Ed25519 host key, custom `tmux` (`--enable-images`), `zsh` login shell | Embed static host keys or gateway private keys; put `authorized_keys` in world-writable `/tmp` |
| `sofa/apps/cli` | `sofa attach [--ssh] [workspace]`, `fzf` picker, atomic local `☁` tmux wrapper, `sofa _connect` reconnect/wake loop | Modify global local tmux bindings or leak `sofa-remote` into other local sessions |
| `klabs/k8s/components/sofa*` & `k8s/tailnet-policy.json` | `sofa-gateway` `ssh` sidecar, split `SopsSecret`, Cilium `:2222` hop, Tailscale `tcp:2222` + `udp:60000-61000` grants/tests | Mount `ts-oauth-secret` in `ssh` or SSH keys in `tailscale`; open `:2222` to non-workspace pods |
| `chezmoi` (`dot_tmux.conf`, `dot_zprofile.tmpl`, `dot_zshrc`, `dot_zsh_aliases.zsh`) | `SOFA_WORKSPACE` tmux settings & Ghostty palette, Mac `sofa-remote` key-table + reset hook, Linux-safe shell/alias guards | Change local Mac tmux or shell behavior outside `☁` wrappers |

**Dependency direction:** `apps/api`, `apps/cli`, `apps/gateway`, and `packages/pod` all depend on `packages/contract`; none depend on each other. Note that `apps/gateway` sends `MIN_CLI_VERSION` to `sofa-api`, so future `MIN_CLI_VERSION` bumps deploy `sofa-gateway` alongside `sofa-api`.

## Data Model & Interfaces

### 1. Prisma 8 Schema & Shared Contract

Add one nullable column to `Workspace` in `apps/api/src/prisma/contract.prisma` (migration `add_workspace_ssh_host_public_key`):

```prisma
// Inside model Workspace:
sshHostPublicKey String?
```

- Cleared (`sshHostPublicKey = null`) in every path that clears `tokenHash` or resets a workspace: `DELETE /v1/workspaces/:idOrName`, `workspace.start` retry/failure, `workspace.start-timeout`, INF-63 `markWorkspaceFailed()` & `POST /v1/workspaces/:idOrName/retry`, and Phase 2 sleep.
- **`packages/contract` (strictly additive — `MIN_CLI_VERSION` stays `"0.2.0"`):**
  - `SshEd25519PublicKeySchema`: `z.string().regex(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA[A-Za-z0-9+/]{44}$/)` (exact 68-char OpenSSH Ed25519 wire format, no comments or whitespace).
  - `WorkspaceReportSchema`: add `sshHostPublicKey: SshEd25519PublicKeySchema.optional()`.
  - `WorkspaceConnectResponseSchema`:
    ```ts
    export const WorkspaceConnectResponseSchema = z.object({
      workspaceId: z.string().uuid(),
      name: WorkspaceNameSchema,
      state: z.literal("running"),
      podIp: z.union([z.ipv4(), z.ipv6()]),
      sshPort: z.number().int().min(1).max(65535),
      sshHostPublicKey: SshEd25519PublicKeySchema,
    });
    ```

### 2. Control Plane (`apps/api`)

- **`WorkspaceCluster` (`apps/api/src/k8s.ts`):** add `getPod(name: string): Promise<{ phase: string; podIp: string | null; deletionTimestamp: string | null; workspaceRunning: boolean } | null>` (`404` -> `null`; uses existing `get` RBAC on `pods` in `sofa-workspaces`, aligned with INF-63).
- **`buildWorkspacePod`:** add `SOFA_GATEWAY_SSH_PUBLIC_KEY` env var (from `sofa-api` env, validated with `SshEd25519PublicKeySchema` at API startup when set) and `ports: [{ name: "ssh", containerPort: 2222 }]` on the `workspace` container.
- **`POST /internal/report` (`:8082`):** persist `report.sshHostPublicKey` onto `Workspace.sshHostPublicKey` whenever present (atomically with `starting -> running`).
- **`GET /v1/workspaces/:idOrName/connect` (`:8081`, behind CLI version gate):**
  - `ApiErrorCode` adds `'WORKSPACE_NOT_RUNNING'` and `'WORKSPACE_UNREACHABLE'`.
  - Lookup by UUID or `name` -> `404 NOT_FOUND` if missing.
  - Require `workspace.state === 'running'` -> else `409 WORKSPACE_NOT_RUNNING`.
  - Require `workspace.sshHostPublicKey !== null` and live `cluster.getPod('ws-' + workspace.id)` satisfying `phase === 'Running' && !deletionTimestamp && podIp !== null && workspaceRunning` -> else `503 WORKSPACE_UNREACHABLE`.
  - Return `200` `WorkspaceConnectResponse` (`sshPort: 2222`).

### 3. Gateway SSH/Mosh Sidecar (`apps/gateway`, `images/gateway`, `klabs`)

```mermaid
sequenceDiagram
  participant MAC as Mac (sofa _connect)
  participant TS as sofa-gateway: tailscale
  participant SSHD as sofa-gateway: sshd + dispatch
  participant API as sofa-api (:8081)
  participant POD as ws-<id>: sshd (:2222) -> tmux

  Note over MAC,POD: Default path: mosh (TCP 2222 bootstrap -> UDP 60000-61000)
  MAC->>TS: SSH -p 2222 sofa@sofa.tail449fb8.ts.net (mosh-server ... -- attach <name>)
  TS->>SSHD: loopback 127.0.0.1:2222
  SSHD->>SSHD: ForceCommand: single sofa-gateway-helper (parse + resolve BEFORE mosh)
  SSHD->>API: GET /v1/workspaces/<name>/connect
  API-->>SSHD: { podIp, sshPort: 2222, sshHostPublicKey } (fails non-zero if unreachable)
  SSHD->>SSHD: write pinned known_hosts (0600) in /tmp; run mosh-server -> sofa-attach
  SSHD-->>MAC: MOSH CONNECT <port> <key> (bootstrap SSH closes)
  MAC->>TS: UDP 100.x.y.z:<port> (mosh-client)
  TS->>SSHD: loopback UDP 127.0.0.1:<port> -> mosh-server
  SSHD->>POD: ssh -tt -i /run/ssh/gateway_ed25519 (pinned known_hosts) sofa@<podIp>
  POD-->>MAC: tmux new-session -A -s main (interactive PTY)
```

- **Hardened non-root `sshd_config` (`ConfigMap/sofa-gateway-ssh`, `defaultMode: 0444`):**
  - `Port 2222`, `ListenAddress 127.0.0.1`, `PidFile none`, `UsePAM no`, `UseDNS no`, `PerSourcePenalties no` (Tailscale userspace netstack proxies all clients from `127.0.0.1`).
  - `HostKey /run/ssh/ssh_host_ed25519_key`, `PermitRootLogin no`, `AllowUsers sofa`, `AuthenticationMethods publickey`, `PasswordAuthentication no`, `KbdInteractiveAuthentication no`, `AuthorizedKeysFile /etc/sofa-ssh/config/authorized_keys` (**from the root-owned read-only ConfigMap, mounted with `subPath`**: kubelet creates a ConfigMap's folder as `0777`, which `StrictModes yes` refuses, while the parents of a `subPath` file are the image's `0755` folders), `StrictModes yes`.
  - `DisableForwarding yes`, `PermitTunnel no`, `PermitUserRC no`, `PermitUserEnvironment no`, `LoginGraceTime 30`, `MaxAuthTries 3`, `ClientAliveInterval 60`, `ClientAliveCountMax 3`.
  - `ForceCommand /usr/local/bin/sofa-gateway-dispatch` (no SFTP subsystem, no shell).
  - Entrypoint (`tini -- /usr/local/bin/sofa-gateway-entrypoint`) copies **only** the two private keys from `/etc/sofa-ssh/secrets/` (mounted `0440`) into RAM-backed `/run/ssh` under `umask 077` (`0600` owned `1000:1000`), then `exec /usr/sbin/sshd -D -e -f /etc/sofa-ssh/config/sshd_config -o "SetEnv=SOFA_API_PRIVATE_URL=$SOFA_API_PRIVATE_URL"`, as sshd does not pass its own environment to `ForceCommand`. `images/gateway/sshd_config` is the source of the ConfigMap's copy.
- **Single-spawn `ForceCommand` (`apps/gateway` -> `sofa-gateway-helper`):**
  - Compiled via `bun build --compile` to `/usr/local/bin/sofa-gateway-helper`. Invoked **once** per connection by `sofa-gateway-dispatch`:
    1. Reads `SSH_ORIGINAL_COMMAND` (rejects empty or `> 1024` bytes), tokenizes single-quoted/plain tokens without a shell, and accepts **only**:
       - `attach <workspace>`
       - `mosh-server new [validated flags: -c <digits>, -s, -i <ip>, -p <port[:port]>, zero or more -l <LOCALE_KEY=VAL> from the 15 POSIX locale names] -- attach <workspace>`
       - Rejects extra args, unknown flags, metacharacters, or invalid `<workspace>` (must match `WorkspaceNameSchema` or UUID) with exit `1`.
    2. Immediately calls `GET ${SOFA_API_PRIVATE_URL}/v1/workspaces/${encodeURIComponent(workspace)}/connect` with `x-sofa-cli-version`, validates response with `WorkspaceConnectResponseSchema`, writes `[<podIp>]:<sshPort> <sshHostPublicKey>\n` to a new `/tmp/sofa-kh.*` file (`0600`, `wx`), and prints `<mode>\t<podIp>\t<sshPort>\t<knownHostsPath>` (failing, without leaving a file, non-zero **before** `mosh-server` starts if the workspace is unreachable or not running!).
  - Thin POSIX `sh` shims:
    - `sofa-gateway-dispatch`: runs `sofa-gateway-helper`, whose output has the path `$kh`, and removes `"$kh"` if it fails afterwards; for `mosh`, `MOSH_SERVER_NETWORK_TMOUT=604800 /usr/bin/mosh-server new -i 127.0.0.1 -p 60000:61000 -c 256 -l LANG=C.UTF-8 -- /usr/local/bin/sofa-attach "$kh" "$ip" "$port"`; for `ssh`, `exec /usr/local/bin/sofa-attach "$kh" "$ip" "$port"`. (Server-side `mosh-server` flags are hardcoded, never taken from client input.)
    - `sofa-attach`: 6-line `sh` script (`trap 'rm -f "$1"' EXIT HUP INT TERM`, then `/usr/bin/ssh -tt -F /dev/null -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$1" -o GlobalKnownHostsFile=/dev/null -o IdentitiesOnly=yes -o IdentityFile=/run/ssh/gateway_ed25519 -o BatchMode=yes -o ForwardAgent=no -o ClearAllForwardings=yes -o ConnectTimeout=5 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o LogLevel=ERROR -p "$3" -- "sofa@$2"`). Zero resident Bun memory during attached sessions!
- **`images/gateway/Dockerfile`:** `debian:trixie-slim`, UID/GID `1000` user `sofa` with login shell **`/bin/sh`** (required by OpenSSH `ForceCommand`; unlocked `*` in `/etc/shadow`, `LANG=C.UTF-8`), `mkdir -p /run/sshd && chmod 0755 /run/sshd`, `openssh-server`, `openssh-client`, `mosh`, `tini`, `/usr/local/bin/{sofa-gateway-helper,sofa-gateway-dispatch,sofa-attach,sofa-gateway-entrypoint}`. Published by `.github/workflows/ci.yml` to private `ghcr.io/nat-e/sofa-gateway:sha-<short>` and `:main`.

### 4. Workspace Pod SSH & Terminal Image (`packages/pod`, `images/workspace`)

- **`images/workspace/Dockerfile` updates (over INF-57):**
  - Add `openssh-server`, `zsh`, `ncurses-term`, and `tmux` runtime libs (`libpng16-16t64`, `libevent-core-2.1-7t64`, `libutf8proc3`). Set `sofa`'s `/etc/passwd` home to `/workspace/home`, login shell to `/usr/bin/zsh`, and unlock account (`*` in `/etc/shadow`).
  - Bake `/run/sshd` (`root:root`, `0755`) and `/var/lib/sofa-sshd` (`1000:1000`, `0700`; parents `/`, `/var`, `/var/lib` are `root:root 0755`, satisfying OpenSSH `StrictModes yes` cleanly!).
  - Remove Debian's stock `tmux` package (so `/usr/local/bin/tmux` is the only `tmux` on `PATH`), build `tmux` in a builder stage from upstream `tmux/tmux` pinned to commit `ce276a1d26271725d8164967cccba4ed11fe2bec` with `./configure --prefix=/usr/local --enable-images --enable-utf8proc --disable-debug`, assert `grep -q -- '-DHAVE_LIBPNG=1' Makefile`, and copy `/usr/local/bin/tmux` into the final image.
- **`packages/pod` (`boot.ts` & `sofa-agent`):**
  - When `SOFA_GATEWAY_SSH_PUBLIC_KEY` is set, `boot.ts` uses `/var/lib/sofa-sshd` (`0700`), writes `authorized_keys` (`0600`), removes any prior key (`rm -f`) before generating a fresh ephemeral Ed25519 host key (`ssh-keygen -t ed25519 -N "" -f /var/lib/sofa-sshd/ssh_host_ed25519_key`), writes `/var/lib/sofa-sshd/sshd_config` (`Port 2222`, `ListenAddress 0.0.0.0`, `HostKey /var/lib/sofa-sshd/ssh_host_ed25519_key`, `PidFile none`, `UsePAM no`, `UseDNS no`, `PerSourcePenalties no`, `PermitRootLogin no`, `AllowUsers sofa`, `AuthenticationMethods publickey`, `PasswordAuthentication no`, `KbdInteractiveAuthentication no`, `AuthorizedKeysFile /var/lib/sofa-sshd/authorized_keys`, `StrictModes yes`, `DisableForwarding yes`, `PermitTunnel no`, `PermitUserRC no`, `PermitUserEnvironment no`, `AcceptEnv TERM COLORTERM`, `SetEnv HOME=/workspace/home SOFA_WORKSPACE=1 SOFA_WORKSPACE_NAME=<name> LANG=C.UTF-8`, `ForceCommand /usr/local/bin/tmux new-session -A -s main`), spawns `/usr/sbin/sshd -D -e -f /var/lib/sofa-sshd/sshd_config`, **waits until TCP `127.0.0.1:2222` accepts connections** (prevents `Connection refused` race on attach), monitors `sshd` alongside `sofa-agent`, and passes the trimmed `sshHostPublicKey` to `sofa-agent` for its ready `POST /internal/report`.

### 5. CLI (`apps/cli`)

- **Config (`~/.config/sofa/config.json` & env):** existing `apiUrl` (`SOFA_API_URL`) remains the only required setting. Optional validated fields/env overrides: `sshHost` (`SOFA_SSH_HOST`, defaults to `new URL(apiUrl).hostname` with `[...]` IPv6 brackets stripped, validated safe hostname/IP), `sshPort` (`SOFA_SSH_PORT`, integer `1..65535`, default `2222`), `sshUser` (`SOFA_SSH_USER`, `/^[a-z_][a-z0-9_-]{0,31}$/`, default `"sofa"`), `sshIdentityFile` (`SOFA_SSH_IDENTITY_FILE`, optional `-i` shell-quoted cleanly for Perl `shellwords` inside `mosh --ssh=...`).
- **`sofa attach [--ssh] [workspace]`:**
  1. If `workspace` is omitted: fetch `GET /v1/workspaces`; if empty exit `1` (`"No workspaces."`); if interactive TTY + `fzf` on `PATH`, run `fzf` over urgency-sorted rows (`name`, `project`, `state`, `agentState`, `branch`) to select `<workspace>` (exiting `0` cleanly if user cancels `fzf` with `Esc`/`Ctrl+C`); else exit `1` (`"Workspace name required."`).
  2. Local wrapper session name: `☁ <name>` (default mosh) or `☁ <name> (ssh)` (`--ssh`). If a local tmux session with exact name `=<session>` already exists, switch/attach immediately (`tmux switch-client -t "=<session>"` if `$TMUX` is set, else `tmux attach-session -t "=<session>"`) before calling the API so re-entering a live wrapper works even while offline.
  3. Otherwise verify target exists via `GET /v1/workspaces/<workspace>` (fail fast on `404`/`archived`/`failed`).
  4. Invoke self (`[process.execPath, ...selfArgs, "_connect", ...(ssh ? ["--ssh"] : []), name]` — handling both compiled Bun binary and dev `node`/`tsx` argv cleanly) inside **one atomic chained tmux command**:
     `tmux new-session -d -s <session> -- <cmd...> \; set -t "=<session>:" status off \; set -t "=<session>:" prefix None \; set -t "=<session>:" key-table sofa-remote \; set -t "=<session>:" mouse off` (`set` needs the `:`, or it looks for a window; `-e` passes on the config variables that are set)
     then switch/attach to `=<session>`. (If `tmux` is not installed, run `_connect` directly in the foreground.)
- **`sofa _connect [--ssh] <name>` (internal wrapper loop):**
  1. Poll `GET /v1/workspaces/<name>` until `state === 'running'`:
     - `queued` / `starting`: print `"Waiting for <name> (<state>)..."`, poll every 1 s up to 5 min.
     - `asleep` / `sleeping`: attempt `POST /v1/workspaces/<name>/wake` (Phase 2 hook; if `404`/`501`, display clear message and wait for Enter/`q` to close), then wait until `running`.
     - `failed` / `archived` / `proposed`: display reason and wait for Enter/`q` before exiting `1` (so the tmux wrapper never vanishes before the user reads it).
  2. Spawn foreground transport (`stdio: "inherit"`):
     - Default (**mosh**): `mosh -4 --port=60000:61000 --ssh="ssh -p <port> -o StrictHostKeyChecking=accept-new -o ForwardAgent=no -o ClearAllForwardings=yes [-i \"<escaped-id>\"]" -- <user>@<host> attach <name>`
     - Both use `-6` instead of `-4` when the host is an IPv6 address.
     - **`--ssh`**: `ssh -4 -tt -p <port> -o StrictHostKeyChecking=accept-new -o ForwardAgent=no -o ClearAllForwardings=yes [-i <id>] -- <user>@<host> attach <name>`
  3. When transport exits, check **`GET /v1/workspaces/<name>/connect`** (3 s timeout — because `mosh-client` exits `0` even on pod crash/OOM/gateway rollout!):
     - Transport exited `0` **and** `/connect` returns `200` -> intentional detach (`Alt+x`), exit `0` cleanly (destroying wrapper session; `detach-on-destroy off` + `client-session-changed` hook returns client cleanly to previous local session).
     - Otherwise fetch `GET /v1/workspaces/<name>`:
       - `asleep` / `sleeping` -> `"Workspace <name> fell asleep. Press Enter to wake, or q to close."` (Enter loops to step 1).
       - `archived` or `404` -> `"Workspace <name> was removed. Press Enter to close."` (exit `0`).
       - `failed` -> `"Workspace <name> failed: <reason>. Press Enter to close."` (exit `1`).
       - Any other state / `503` / unreachable -> `"Disconnected from <name>. Press Enter to reconnect, or q to close."` (Enter loops to step 1).

### 6. `klabs` & `chezmoi` Changes

| Repo & Path | Exact Change |
| --- | --- |
| `klabs/k8s/components/sofa/secrets/sofa-gateway-ssh.yaml` | New `SopsSecret` (`sync-wave: "-1"`) -> `Secret/sofa-gateway-ssh` holding `ssh-host-ed25519-key` and `gateway-client-ed25519-key`. |
| `klabs/k8s/components/sofa/deployment_gateway.yaml` & `renovate.json` | Add `imagePullSecrets: [{ name: ghcr-pull }]`, `ConfigMap/sofa-gateway-ssh` (`sshd_config`, `authorized_keys`, `defaultMode: 0444`, each mounted with `subPath` in `/etc/sofa-ssh/config`), dedicated `emptyDir`s (`medium: Memory`, `16Mi` each) at `/run/ssh` and `/tmp` (separate from `tailscale`'s `/tmp`), and container `ssh` (`ghcr.io/nat-e/sofa-gateway:sha-<short>@sha256:<digest>`, `restricted` securityContext, `SOFA_API_PRIVATE_URL=http://sofa-api-private.sofa.svc.cluster.local:8081`, `requests: 25m / 32Mi`, `limits: 256Mi`). Exclude `ghcr.io/nat-e/sofa-gateway` in `klabs/renovate.json`. Never mount `ts-oauth-secret` in `ssh` or SSH keys in `tailscale`. |
| `klabs/k8s/components/sofa/deployment_api.yaml` | Add `SOFA_GATEWAY_SSH_PUBLIC_KEY` env var (public key matching `gateway-client-ed25519-key`). |
| `klabs/k8s/components/sofa/network_policy.yaml` | In `CiliumNetworkPolicy/sofa-gateway`, add egress rule: `k8s:io.kubernetes.pod.namespace: sofa-workspaces` + `app.kubernetes.io/managed-by: sofa` + `matchExpressions: [{ key: sofa.k-labs.io/workspace-id, operator: Exists }]` -> TCP `2222` (excludes future Phase 2 `prepare` jobs). |
| `klabs/k8s/components/sofa-workspaces/network_policy.yaml` | In `CiliumNetworkPolicy/sofa-workspaces`, replace `ingress: [{}]` with ingress from `k8s:io.kubernetes.pod.namespace: sofa` + `app.kubernetes.io/name: sofa-gateway` -> TCP `2222`. |
| `klabs/k8s/tailnet-policy.json` | Expand user -> `tag:sofa-gateway` `grants[].ip` from `["tcp:443"]` to `["tcp:443", "tcp:2222", "udp:60000-61000"]`. Add `tests` asserting `tcp:2222` and `udp:60000`/`61000` are accepted while `tcp:22`, `tcp:8081`, `tcp:9002`, `udp:59999`, and `udp:61001` are denied. |
| `chezmoi/dot_tmux.conf` | Inside `%if "#{!=:$SOFA_WORKSPACE,}"` (with `@catppuccin_session_icon "☁ "` and `@catppuccin_session_text " $SOFA_WORKSPACE_NAME"` set **before** `run ~/.config/tmux/plugins/catppuccin/catppuccin.tmux`): set `terminal-features` `xterm-256color:clipboard:RGB:extkeys:hyperlinks` and `tmux-256color:clipboard:RGB:extkeys:hyperlinks:kittygraphics`; set `terminal-overrides` `Ms=\E]52;c;%p2%s\007` for both; set `window-style 'fg=#cdd6f4,bg=#1e1e2e'` and `pane-colours[0..15]` to Ghostty's Catppuccin Mocha palette; guard `M-q` to run `kill-window` when `agent-tmux` is absent. Inside `%if "#{==:$SOFA_WORKSPACE,}"`: guard `tmux-resurrect`/`tmux-continuum`, bind `bind -T sofa-remote M-s run-shell '~/.local/bin/agent-tmux pick'`, and add `set-hook -g client-session-changed 'switch-client -T "#{key-table}"'`. |
| `chezmoi/dot_zprofile.tmpl`, `dot_zshrc`, `dot_zsh_aliases.zsh` | Guard `brew shellenv` on `[[ -x ".../bin/brew" ]]`; wrap all 3 `antidote` lines (`autoload`, `antidote bundle`, `source ${zsh_plugins}.zsh`) in one guard; guard `eza`/`bat` aliases in `dot_zsh_aliases.zsh` with `(( $+commands[eza] ))` / `(( $+commands[bat] ))`; guard `mise`, `starship`, `zoxide`, `fzf`, and `atuin` with `(( $+commands[...] ))`. |

## Key Decisions & Assumed Defaults

**Decisions:**
- **Resolve pod IP + pinned host key via `sofa-api` (`GET /v1/workspaces/:id/connect`) instead of giving `sofa-gateway` K8s RBAC:** Keeps `sofa-gateway` at zero Kubernetes RBAC (`automountServiceAccountToken: false`) while ensuring host-key verification on every internal SSH hop.
- **Gateway `sshd` on `127.0.0.1:2222` + `mosh-server` on `127.0.0.1:60000:61000` (with `mosh -4`) over port `22` / `CAP_NET_BIND_SERVICE`:** Preserves `restricted` PodSecurity, keeps listeners off pod `eth0`, and matches Tailscale userspace netstack's IPv4 loopback forwarding deterministically.
- **Single-spawn TypeScript `sofa-gateway-helper` (`apps/gateway`) + 6-line `sh` `exec` shim:** Stays in our all-TS monorepo reusing `@sofa/contract`, fails fast before starting `mosh-server` if unreachable, and holds 0 MB resident Bun memory during attached sessions.
- **Root-owned ConfigMap `authorized_keys` on gateway + baked `/var/lib/sofa-sshd` (`0700`) on workspace pods:** Keeps `StrictModes yes` enabled everywhere without tripping over kubelet `emptyDir` (`2775`) or `/tmp` (`1777`).
- **Build `tmux` (`--enable-images --enable-utf8proc`, commit `ce276a1d`) in `images/workspace` and replace stock Debian `tmux`:** Required for `copy-mode-line-numbers`, `pane-colours`, and nested Kitty images (`tmux-256color:...:kittygraphics`) on `sofa attach --ssh`.
- **Per-session `key-table sofa-remote` + `client-session-changed` hook:** Forwards every key/mouse event to the pod while keeping `Alt+s` local and cleanly resetting key-table when detaching or destroying `☁ <name>`.

**Assumed defaults:**
- **`sofa attach --ssh` uses a separate wrapper session `☁ <name> (ssh)`:** Lets you view an image over SSH without tearing down an active mosh session.
- **`sofa-gateway` SSH port `2222` and user `sofa`:** Derived automatically from `apiUrl`'s hostname in `sofa` CLI config with optional overrides.
- **Workspace `sshd` uses `ForceCommand /usr/local/bin/tmux new-session -A -s main`:** Recreates `main` cleanly if the last tab was closed.

## Acceptance Criteria (Test Gate)

**`nat-e/sofa` automated checks & tests:**
- [ ] `pnpm check` and `pnpm test` pass cleanly (including Prisma 8 migration check/verify for `Workspace.sshHostPublicKey`).
- [ ] **API integration (`apps/api`):** `POST /internal/report` stores valid 68-char Ed25519 `sshHostPublicKey` and rejects malformed keys; `GET /v1/workspaces/:idOrName/connect` returns `200` with `{ workspaceId, name, state: "running", podIp, sshPort: 2222, sshHostPublicKey }` only when `phase === 'Running' && !deletionTimestamp && workspaceRunning`, `409 WORKSPACE_NOT_RUNNING` when not running, `503 WORKSPACE_UNREACHABLE` when terminating/unready/missing key, and `404` when missing; `DELETE` clears `sshHostPublicKey`.
- [ ] **Gateway unit tests (`apps/gateway`):** accepts valid `attach <name>` and `mosh-server new ... -- attach <name>` (including multiple `-l` locale vars and single-quoted tokens); rejects empty commands, `> 1024` bytes, arbitrary commands, metacharacters, unknown flags, and invalid workspace names; fails non-zero before starting `mosh-server` when `/connect` returns `409`/`503`.
- [ ] **Pod & CLI unit tests (`packages/pod`, `apps/cli`):** `boot.ts` generates a fresh Ed25519 host key in `/var/lib/sofa-sshd`, waits for TCP `:2222`, and reports `sshHostPublicKey`; CLI tests cover `sofa attach` argument/config/IPv6/identity-quoting resolution, `fzf` cancel (`0`), atomic chained `tmux new-session \; set ...` commands, and `_connect` checking `/connect` on exit `0` (distinguishing clean detach from pod crash/sleep).
- [ ] **CI:** builds and runs a live loopback `--read-only --tmpfs /run/ssh --tmpfs /tmp --user 1000:1000` container smoke test for `ghcr.io/nat-e/sofa-gateway` with a root-owned read-only `authorized_keys` mount (confirming `StrictModes yes` accepts key auth, shell/`id`/`-L` fail, and `attach`/`mosh-server` hit a mock `:8081` API and write pinned `known_hosts`), and publishes `ghcr.io/nat-e/sofa-gateway` and updated `ghcr.io/nat-e/sofa-workspace` on `main`.

**`nat-e/klabs`, `chezmoi`, & live end-to-end verification from the Mac:**
- [ ] `klabs` `checks.yml` passes, `k8s/tailnet-policy.json` passes Tailscale policy tests (including `udp:61001` deny), and Argo CD syncs `sofa` and `sofa-workspaces` cleanly under `restricted` PodSecurity with zero restarts.
- [ ] **Gateway security (negative checks):** `ssh -p 2222 sofa@sofa.tail449fb8.ts.net` (shell), `id`, `-L` forwarding, and `sftp` are refused; inside `sofa-gateway`'s `ssh` container `/var/run/secrets/kubernetes.io` and `ts-oauth-secret` are absent and connections to `postgres-rw.kflix:5432` fail; from a workspace pod connections to another workspace pod's `:2222` fail.
- [ ] **Mosh, crash recovery, & SSH parity:** `sofa attach <workspace>` opens `☁ <name>` over mosh with one tmux bar (`☁ <name>`), Catppuccin Mocha panel colours in Pi, immediate local echo, working `Shift+Enter`, `Alt+h/l/n/1..9/c/q`, OSC 52 copy, and `Alt+s` escape without swallowing the first keypress after leaving `☁ <name>`. Closing the laptop/switching Wi-Fi resumes seamlessly; killing the workspace pod mid-mosh shows the reconnect prompt instead of closing silently; `sofa attach --ssh <workspace>` shows Kitty images in Pi and clickable OSC 8 hidden links.
- [ ] **Dotfiles in pod:** opening a new `zsh` tab inside the pod starts cleanly (`ls`/`cat` work without `eza`/`bat`, zero Homebrew/`antidote` errors), and `tmux` does not run `tmux-resurrect`.

**High-risk areas (human diff check required):** `apps/gateway` `$SSH_ORIGINAL_COMMAND` parser & `ForceCommand` shims, `sshd_config` hardening (`sofa-gateway` and workspace pods), `SopsSecret` `sofa-gateway-ssh.yaml`, `CiliumNetworkPolicy` `:2222` rules, and `k8s/tailnet-policy.json`.
