# Open a workspace's web app from any browser

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-67](https://linear.app/kotor/issue/INF-67/open-a-workspaces-web-app-from-any-browser)

## Goal & Outcome

Give every workspace its own HTTPS address (`https://<preview>-<token>.<preview-domain>`) for each declared preview port, with live reload over WebSockets, reachable from any browser on Mac or phone without logging in. Previews live on a separate registrable domain from `k-labs.io` so untrusted workspace pages cannot act on Argo CD or Grafana with the user's session, and preview tokens never appear in logs, `Referer` headers, or the CLI's offline cache.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Shared contract (`packages/contract`):** export `isAllowedPreviewPort()` (`1024..65535` excluding `2222`), `PreviewNameSchema`, `PreviewSchema`, `PreviewUrlSchema`, and `WorkspaceUrlsResponseSchema` (re-exported from `index.ts`). No Prisma schema migration and `MIN_CLI_VERSION` stays `"0.2.0"`.
  - **Public reverse proxy & WebSockets (`apps/api`):** host-based public HTTP server on `:8080` (`apps/api/src/public-server.ts`) streaming HTTP and raw WebSocket `upgrade` connections to `http://<podIp>:<port>` with zero body buffering, 128-bit `previewToken` lookup + length-guarded `timingSafeEqual`, singleflight 5 s pod-IP cache keyed by `${workspaceId}:${version}`, `PublicServer.revokeWorkspace()` destroying open WebSockets and evicting cache (wired into both `onWorkspaceRevoked` and `onWorkspaceFailed` in `main.ts`), strict request & response hop-by-hop stripping, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow`, exact `X-Forwarded-Proto: https`, WS caps/timeouts, clean `SIGTERM` drain + `closeAllConnections()`, and redacted structured logs. Unmatched hosts (and all hosts when `SOFA_PREVIEW_DOMAIN` is unset) route to the Hono public app.
  - **Pod env injection (`apps/api/src/workspace-manifests.ts`):** local `previewEnvName()` helper injecting `SOFA_PREVIEW_URL_<UPPER_NAME>` into the `workspace` container for each `Project.previews[]` when `SOFA_PREVIEW_DOMAIN` is configured.
  - **Private API & CLI (`apps/api`, `apps/cli`):** `GET /v1/workspaces/:idOrName/urls` on `:8081` (keeping secret preview URLs out of `WorkspaceSchema` and `~/.cache/sofa/workspaces.json`) and `sofa urls [workspace] [--json]` (using direct `fetchWorkspaces` + `fzf` picker when omitted, never touching cache).
- **In scope (`nat-e/klabs`, depends on `INF-54`/`INF-57` `klabs` deploy PR):**
  - `terraform/live/config.hcl`: route `*.<preview-domain>` (`access = false`, apex registrable domain on Cloudflare) through the existing Cloudflare Tunnel to `Gateway/internal`.
  - `k8s/components/sofa/`: `HTTPRoute/sofa-previews` (`http_route_previews.yaml`, added to `kustomization.yaml`) on `Gateway/internal` (`timeouts.request: 0s`, backend `sofa-api-public:8080`), `SOFA_PREVIEW_DOMAIN` env var on `deployment_api.yaml`, and `CiliumNetworkPolicy/sofa-api` updates (ingress `fromEntities: [ingress]` -> TCP `8080`; egress to workspace pods -> `port: "1024", endPort: 2221` and `port: "2223", endPort: 65535`).
  - `k8s/components/sofa-workspaces/network_policy.yaml`: allow ingress from `sofa/sofa-api` -> `port: "1024", endPort: 2221` and `port: "2223", endPort: 65535`.
  - `k8s/components/monitoring/config.alloy`: `stage.replace` placed right after `stage.cri {}` in `loki.process "pod_logs"` scrubbing `(?i)-([0-9a-f]{32})\.<escaped-preview-domain>` -> `****` (case-insensitive, covers `cilium-envoy` and `cloudflared` before any `stage.structured_metadata`).
  - `k8s/components/monitoring/prometheus_rule.yaml`: exclude `sofa-api-public` Envoy cluster from `GatewayBackendErrors` so sleeping/restarting preview tabs (`502`/`503`) don't trigger alert spam.
- **Out of scope:**
  - Expo / Metro bundler mobile adjustments and Phase 0 Test 6 phone check (INF-68).
  - Phase 4 `POST /webhooks/metorial` on `sofa.k-labs.io`.
  - Auto-waking a sleeping workspace on browser visit (`503` prevents stray tabs/crawlers from taking slots).

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph client ["Browser (Mac / Phone)"]
    BR["HTTPS + WSS\nhttps://web-&lt;token&gt;.&lt;preview-domain&gt;"]
    CLI["sofa CLI\nsofa urls [workspace]"]
  end

  subgraph edge ["Cloudflare (separate apex domain)"]
    CF["Cloudflare Edge + Tunnel\n*.&lt;preview-domain&gt; (access = false)\nUniversal SSL + Always Use HTTPS"]
  end

  subgraph klabs ["klabs cluster"]
    GW_INT["Gateway/internal (Envoy)\nHTTPRoute timeouts.request: 0s"]
    TS["sofa-gateway (Tailscale)"]
    subgraph ns_sofa ["Namespace: sofa"]
      PUB["sofa-api :8080 (node:http)\nHost dispatch -> PreviewProxy\n(HTTP stream + WS upgrade + revoke)"]
      PRIV["sofa-api :8081 (Hono)\nGET /v1/workspaces/:idOrName/urls"]
      HOOK["Hono public app\n(future /webhooks/metorial)"]
    end
    PG[("kflix Postgres\nWorkspace.previewToken\n+ Project.previews")]
    K8S["Kubernetes API\ngetPod() (5s singleflight cache)"]
    subgraph ns_ws ["Namespace: sofa-workspaces"]
      POD["Pod ws-&lt;id&gt;\nSOFA_PREVIEW_URL_WEB\nVite / dev server :4101"]
    end
    LOKI["Alloy -> Loki\n(?i)-([0-9a-f]{32}) -> ****"]
  end

  BR --> CF --> GW_INT -->|"Cilium fromEntities:[ingress] :8080"| PUB
  PUB -->|"unmatched host"| HOOK
  PUB -->|"token lookup"| PG
  PUB -->|"podIp lookup"| K8S
  PUB -->|"HTTP + WS :1024-2221,2223-65535\nHost + X-Forwarded-Proto: https"| POD
  CLI --> TS --> PRIV --> PG
  GW_INT -.-> LOKI
  PUB -.-> LOKI
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `packages/contract` | `isAllowedPreviewPort()`, `PreviewNameSchema`, `PreviewSchema`, `PreviewUrlSchema`, `WorkspaceUrlsResponseSchema` | Expose `previewToken` on `WorkspaceSchema`; export single-consumer `previewEnvName()` |
| `apps/api/src/preview-url.ts` | The format of preview addresses: `parsePreviewDomain()`, `buildPreviewUrls()` (leaves out disallowed ports, for both pods and `GET /urls`), `matchPreviewHost()` | Know about HTTP, workspaces' states or pods |
| `apps/api/src/public-server.ts` | `node:http` server (`requestTimeout = 0`, `headersTimeout = 15_000`), host dispatch, 5 s drain -> `closeAllConnections()` on shutdown; its internal `PreviewProxy`: token + state + preview resolution, 5 s singleflight pod-IP cache, zero-buffering HTTP & WebSocket proxying, `Map<workspaceId, Set<Socket>>` tracking, `revokeWorkspace()`, `close()`, `Referrer-Policy: no-referrer`, redacted logging | Route `*.<previewDomain>` or apex `<previewDomain>` into webhook handlers; log `previewToken`, raw `Host`, or query strings; proxy to `archived`/non-`running`/terminating pods or port `2222`; leak unhandled async rejections |
| `apps/api/src/workspace-manifests.ts` | Local `previewEnvName()` injecting `SOFA_PREVIEW_URL_<NAME>` into `workspace` container only | Inject preview URLs into service containers; log manifests |
| `apps/api/src/workspace-routes.ts` & `apps/cli` | `GET /v1/workspaces/:idOrName/urls`, `sofa urls [workspace] [--json]` (direct `fetchWorkspaces` + `fzf`) | Store preview URLs or tokens in `~/.cache/sofa/workspaces.json` |
| `klabs` (`tunnel`, `sofa`, `sofa-workspaces`, `monitoring`) | Wildcard tunnel, `HTTPRoute` (`timeouts.request: 0s`), `:8080` ingress + preview-port egress, case-insensitive Alloy token scrubbing, `GatewayBackendErrors` exclusion | Put `<preview-domain>` under `k-labs.io`; open `:2222` to `sofa-api` |

## Data Model & Interfaces

No Postgres schema changes: `Workspace.previewToken` (`String @unique`, 32-char lowercase hex) and `Preview` (`projectId`, `name`, `port`) already exist.

### 1. Preview URL Format, Env Vars & Shared Contract (`packages/contract`, `workspace-manifests.ts`)

- **URL format:** `https://<previewName>-<previewToken>.<previewDomain>` (subdomain label `<= 63` chars).
- **Port validation (`packages/contract/src/project.ts`):** export `isAllowedPreviewPort(port: number): boolean` (`Number.isInteger(port) && port >= 1024 && port <= 65535 && port !== 2222`), used by `ProjectConfigSchema`, `PreviewProxy`, and `GET /urls` (updating `project.test.ts` fixtures that previously used ports `< 1024`).
- **Contract additions (`packages/contract/src/workspace.ts`, re-exported from `index.ts`):**
  - `PreviewUrlSchema`: `z.object({ name: z.string(), port: z.number().int(), url: z.string() })`
  - `WorkspaceUrlsResponseSchema`: `z.object({ workspaceId: z.string(), name: z.string(), state: WorkspaceStateSchema, previews: z.array(PreviewUrlSchema) })`
- **Pod env injection (`apps/api/src/workspace-manifests.ts`):** validate optional `SOFA_PREVIEW_DOMAIN` at startup (trimmed, lowercased, single trailing dot stripped, >= 2 DNS-1123 labels, length `<= 189`, no scheme/wildcard/port; invalid value throws at startup). Local `previewEnvName(name)` maps `name` -> `SOFA_PREVIEW_URL_${name.toUpperCase().replaceAll('-', '_')}` on `workspace` container only. Extend internal `findStartingWorkspace()` to return `{ workspace, previewToken }`.

### 2. Public Reverse Proxy & WebSockets (`apps/api`)

**Host parsing & dispatch (`public-server.ts`):**
- `createPublicServer({ database, cluster, previewDomain, fallbackApp })` sets `server.requestTimeout = 0` (so SSE never cuts at 5 min) and `server.headersTimeout = 15_000`.
- When `previewDomain` is `undefined`, no host is treated as a preview host (all HTTP goes to `fallbackApp` via `getRequestListener(fallbackApp.fetch)`, all `upgrade` gets `404`).
- When `previewDomain` is set: strip optional `:port` **first**, then optional single trailing `.`, then lowercase. If host equals `previewDomain` (apex) -> `404` (never reaches webhook fallback). If host ends with `.${previewDomain}` -> route exclusively to `PreviewProxy`. All other hosts go to `fallbackApp` (HTTP) or `404` (`upgrade`).
- `matchPreviewHost(hostHeader, previewDomain)` does all of this in one step and returns `{ isUnderDomain, host }`. `host` is `{ previewName, previewToken, canonicalHost }` for a single subdomain label that is a `PreviewNameSchema` name, `-` and 32 lowercase hex characters, or else `null`.

**Target resolution, caching & revocation (`PreviewProxy`):**
- `findWorkspaceByPreviewToken(database, previewToken)` queries `@unique` `previewToken`, verifies equality with length-guarded `timingSafeEqual` (`a.length === b.length && timingSafeEqual(a, b)`), and returns `{ id, name, state, version, updatedAt, previews } | null`.
- All DB (`DatabaseUnavailableError`) and K8s errors are caught inside request/upgrade handlers and answered with `503 Service Unavailable` (`Referrer-Policy: no-referrer`, `Connection: close`, redacted logs) so unhandled async rejections never crash Node 26.
- Decision rules:
  - Unknown token, `archived`, unknown `previewName`, or `!isAllowedPreviewPort(port)` -> **`404 Not Found`** (identical response, `Connection: close`).
  - `state !== 'running'` -> **`503 Service Unavailable`** (`Cache-Control: no-store`, `Connection: close`, minimal HTML for `Accept: text/html` else plain text).
  - `state === 'running'`: resolve live `podIp` via 5 s cache keyed by `${workspaceId}:${version}` (singleflight `cluster.getPod(resourceName(workspaceId))` keyed by `${workspaceId}:${version}`). Accept pod only when `phase === 'Running' && deletionTimestamp === null && podIp !== null && pod.workspaceId === workspace.id && isPodOfWorkspace(workspace, pod.startVersion)`. Dial `{ host: podIp, port }` (IPv6-safe) with a `10_000 ms` upstream TCP connect timeout.
  - **`revokeWorkspace(workspaceId)`** (wired into **both** `onWorkspaceRevoked` and `onWorkspaceFailed` in `main.ts`): evicts cache entries, marks every lookup that still runs as revoked for this workspace, so that it answers `503` instead of using what it read before (no counter per workspace, which would grow forever), and **immediately destroys all active WebSocket sockets** in `wsByWorkspace.get(workspaceId)`. Upstream connect errors (`ECONNREFUSED`, `EHOSTUNREACH`, `ETIMEDOUT`, `ENETUNREACH`) also evict the cache entry immediately.

**Strict HTTP & WebSocket forwarding rules:**
- **Origin-form URL check:** reject `req.url` not starting with `/` (except `OPTIONS *`) with `400 Bad Request` (`Connection: close`). Strip query strings for logs via `indexOf('?')`.
- **Hop-by-hop stripping (applied BEFORE setting forwarding/security headers on BOTH requests and responses):** strip `connection`, every header name listed in `connection`, `keep-alive`, `proxy-authenticate`, `proxy-authorization`, `te`, `trailer`, `transfer-encoding`, `upgrade`, plus `forwarded` (RFC 7239) on requests.
- **HTTP (`node:http.request`):**
  - After stripping request hop-by-hop headers, set `host: canonicalHost`, overwrite `x-forwarded-proto: https`, `x-forwarded-host: canonicalHost`, `x-forwarded-port: 443`, append client IP to `x-forwarded-for`.
  - Detect client abort via `res.on('close', () => { if (!res.writableEnded) upstreamReq.destroy(); })` (not `req.on('close')`).
  - On upstream response: strip response hop-by-hop headers (especially `transfer-encoding`!) BEFORE setting `referrer-policy: no-referrer` and `x-robots-tag: noindex, nofollow`. On upstream error or premature close (`!upstreamRes.complete`): if `!res.headersSent`, send `502 Bad Gateway` (`Connection: close`); if `res.headersSent`, call `res.destroy()` (never ending normally on a truncated bundle).
- **WebSocket (`server.on('upgrade')`):**
  - Synchronously attach `clientSocket.on('error', ...)` and call `clientSocket.pause()` before any `await`, and track client disconnect so in-flight auth/upstream requests abort cleanly.
  - Validate `req.method === 'GET'`, `Connection` includes token `upgrade`, `Upgrade` equals `websocket` (case-insensitive), `Sec-WebSocket-Key` is non-empty, and `req.url` starts with `/` (else `400`).
  - Enforce caps (`MAX_WS_PER_WORKSPACE = 64`, `MAX_WS_GLOBAL = 256` -> `503`), `15_000 ms` handshake timeout, and `5_000 ms` half-close timeout after `'end'`.
  - Reuse the HTTP request header sanitizer (preserving `Authorization`, `User-Agent`, `Cookie`, `Origin`, `Sec-WebSocket-*`), then explicitly set `connection: Upgrade`, `upgrade: websocket`, `host: canonicalHost`, and `x-forwarded-*`.
  - On upstream `upgrade`: verify upstream returned `upgrade: websocket` (else destroy the upstream socket, answer `502` and close); serialize `HTTP/1.1 101 Switching Protocols` from the same sanitized response headers as HTTP, in lowercase (without any upstream `Referrer-Policy`/`X-Robots-Tag`, and rejecting CR/LF) plus `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex, nofollow`; flush `head`/`upstreamHead`; `setNoDelay(true)`, `setTimeout(0)`; pipe bidirectionally; track in `wsByWorkspace`.
  - On non-101 upstream response: strip hop-by-hop headers (especially `transfer-encoding`!), buffer up to `64 KiB`, write exact `Content-Length` (none on `204`, only the pod's own on `304`), `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow`, `Connection: close`, and close `clientSocket`.
- **Graceful `SIGTERM` shutdown (`main.ts`):** `publicServer.close()` destroys all active WebSocket sockets immediately, refuses new ones with `503`, calls `server.close()`, and after a `5_000 ms` drain timeout abort active proxy requests and call `server.closeAllConnections()` so SSE/long streams never stall shutdown past K8s's 30 s grace period.
- **Redacted structured logging:** `{ listener: 'public', kind: 'preview' | 'preview_ws', preview, workspaceId, method, path, status, durationMs }` — **`host`, `previewToken`, and query strings are never logged**.

### 3. Private API & CLI (`apps/api`, `apps/cli`)

- **`GET /v1/workspaces/:idOrName/urls` (`:8081`):** `ApiErrorCode` adds `'PREVIEW_NOT_CONFIGURED'` and `'WORKSPACE_ARCHIVED'`. Check order: `503 PREVIEW_NOT_CONFIGURED` if `SOFA_PREVIEW_DOMAIN` is unset -> `404 NOT_FOUND` -> `409 WORKSPACE_ARCHIVED` -> `200` `WorkspaceUrlsResponse` filtering `isAllowedPreviewPort(p.port)`, ordered by `name ASC`.
- **`sofa urls [workspace] [--json]` (`apps/cli`):** when omitted, calls `fetchWorkspaces` directly (never `workspacesCache.fetch`, never writing `~/.cache/sofa/`); opens `fzf` when interactive (exit `0` on `1`/`130`, clear error on `ENOENT`/missing `fzf`); calls `GET /v1/workspaces/${encodeURIComponent(workspace)}/urls` (with `.`/`..` guard); prints aligned `NAME  PORT  URL` table (or `"Workspace <name> has no previews."`, or JSON).

### 4. `klabs` Routing, Network Policies, Log Redaction & Alerts (`nat-e/klabs`)

**One-time user prerequisite:** Buy a separate registrable apex domain `<preview-domain>`, add it to the Cloudflare account holding `k-labs.io` with **Always Use HTTPS** enabled, and ensure `CLOUDFLARE_API_TOKEN` has `Zone:Read` + `DNS:Edit` on that zone if zone-scoped.

| Path / Resource | Specification |
| --- | --- |
| `terraform/live/config.hcl` | Add `"*.<preview-domain>" = { access = false }` to `cluster.hostnames`. |
| `k8s/components/sofa/http_route_previews.yaml` (+ `kustomization.yaml`) | `HTTPRoute/sofa-previews` on `Gateway/internal` (`namespace: gateway`), `hostnames: ["*.<preview-domain>"]`, `PathPrefix /`, `timeouts: { request: 0s }`, backend `sofa-api-public:8080`. |
| `k8s/components/sofa/deployment_api.yaml` | Add `SOFA_PREVIEW_DOMAIN: <preview-domain>` env var. |
| `k8s/components/sofa/network_policy.yaml` | In `CiliumNetworkPolicy/sofa-api`: add ingress `fromEntities: [ingress]` -> TCP `8080`; add egress to `sofa-workspaces` (`app.kubernetes.io/managed-by: sofa`, `sofa.k-labs.io/workspace-id` `Exists`) -> `port: "1024", endPort: 2221` and `port: "2223", endPort: 65535`. |
| `k8s/components/sofa-workspaces/network_policy.yaml` | Allow ingress from `sofa/sofa-api` -> `port: "1024", endPort: 2221` and `port: "2223", endPort: 65535`. |
| `k8s/components/monitoring/config.alloy` | Right after `stage.cri {}` in `loki.process "pod_logs"`, add `stage.replace` with `expression = '(?i)-([0-9a-f]{32})\\.<escaped-preview-domain>'`, `replace = "****"`. |
| `k8s/components/monitoring/prometheus_rule.yaml` | Exclude `sofa-api-public` Envoy cluster from `GatewayBackendErrors` so sleeping/restarting workspace previews don't fire alert emails. |

## Key Decisions & Assumed Defaults

**Decisions:**
- **Cloudflare Tunnel + `Gateway/internal` (`timeouts.request: 0s`) over direct `Gateway/kflix` + `cert-manager`:** Matches `docs/spec.md`, gives free wildcard DNS + Universal SSL via one line in `config.hcl`, and keeps `kflix`'s IP hidden.
- **Separate `GET /v1/workspaces/:idOrName/urls` endpoint:** Keeps 128-bit preview tokens out of `WorkspaceSchema`, `~/.cache/sofa/workspaces.json`, and `agent-tmux`.
- **Native `node:http` streaming + raw `upgrade` proxy on `:8080` (`requestTimeout = 0`, 5 s `SIGTERM` drain):** Zero buffering, full WS/SSE support, strict hop-by-hop & header security, zero new deps.
- **`PreviewProxy` owns WS tracking + `revokeWorkspace()` wired into both `onWorkspaceRevoked` and `onWorkspaceFailed`:** Immediately severs open WebSockets and evicts cached pod IPs on archive, fail, or sleep.
- **Case-insensitive Alloy `stage.replace` + `GatewayBackendErrors` exclusion:** Prevents mixed-case `Host` tokens from leaking into Loki and prevents sleeping previews from spamming alert emails.

**Assumed defaults:**
- **Limits & timeouts:** 5 s pod-IP cache TTL, 10 s upstream connect timeout, 15 s WS handshake timeout, 5 s WS half-close timeout, 64 WS/workspace & 256 global WS cap, 64 KiB non-101 WS response cap, 5 s `SIGTERM` HTTP drain before `closeAllConnections()`.
- **No auto-wake on preview hit; `X-Robots-Tag: noindex, nofollow` alongside `Referrer-Policy: no-referrer`.**

## Acceptance Criteria (Test Gate)

**`nat-e/sofa` automated checks & tests (`pnpm check`, `pnpm test`, `pnpm build`):**
- [ ] **Contract & manifest tests:** `isAllowedPreviewPort()` and `ProjectConfigSchema` accept `1024..2221` and `2223..65535` and reject `< 1024` and `2222`; `buildPod()` injects `SOFA_PREVIEW_URL_<UPPER_NAME>` on `workspace` only when `SOFA_PREVIEW_DOMAIN` is set; invalid `SOFA_PREVIEW_DOMAIN` fails startup.
- [ ] **Public proxy & WebSocket integration tests (live local upstream HTTP + WS server, Postgres 18, fake `WorkspaceCluster`):**
  - Valid HTTP (including uppercase hex tokens, hyphenated names, chunked/SSE) streams cleanly, strips request & response hop-by-hop headers (blocking `Connection: X-Forwarded-Proto` attacks), overwrites `x-forwarded-proto: https`, sets `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex, nofollow`, and handles client abort (`res.on('close')`), upstream error/truncation *after* headers sent (`res.destroy()`), DB/K8s errors (`503`), and `SIGTERM` draining active SSE within timeout.
  - WebSocket `upgrade` completes `101` (with `head`/`upstreamHead`), rejects non-`GET` / `Upgrade: h2c` / missing `Sec-WebSocket-Key` / non-`websocket` upstream `101`, forwards chunked non-101 rejections cleanly without `Transfer-Encoding` corruption, enforces WS caps (`503`), and immediately closes active WS sockets on `revokeWorkspace()` (`DELETE`/fail) and `SIGTERM`.
  - Apex `<preview-domain>`, bad token, unknown preview, runtime DB row on port `2222` or `< 1024`, and `archived` all return `404`; non-`running` / terminating pods return `503`; `ECONNREFUSED` returns `502` and evicts cache; unset `SOFA_PREVIEW_DOMAIN` sends all HTTP to `fallbackApp` and all `upgrade` to `404`.
  - Captured structured logs contain zero occurrences of any `previewToken`, raw preview `Host`, or query string.
- [ ] **Private API & CLI tests:** `GET /v1/workspaces/:idOrName/urls` enforces `503 -> 404 -> 409 -> 200` and filters disallowed ports; `WorkspaceSchema` never leaks `previewToken`; `sofa urls` covers arg, `--json`, `fzf` picker + cancel (`0`) + missing `fzf`, 0 previews, and zero writes to `~/.cache/sofa/`.

**`nat-e/klabs` & live end-to-end verification:**
- [ ] `klabs` `checks.yml` (incl. Alloy syntax check & `promtool check rules`) and OpenTofu `plan.yml` pass.
- [ ] **Browser & live reload (Mac + phone):** Watch Club `web` preview opens over HTTPS without login, `http://` redirects `301 https://`, `Secure` cookie login works, Vite HMR reloads over `wss://` past 15 s, and `Referrer-Policy: no-referrer` is set.
- [ ] **Security & isolation:** Loki logs (`cilium-envoy`, `sofa-api`, `cloudflared`) contain zero raw tokens (including after an uppercase `Host` request); `sofa-api` cannot reach workspace `:2222`; sleeping/removing workspace returns `503`/`404` immediately; `<preview-domain>` storage/cookies are isolated from `k-labs.io`.

**High-risk areas (human diff check required):** `apps/api/src/public-server.ts` (auth, hop-by-hop stripping, raw WS upgrade/caps/revocation, streaming error handling), `CiliumNetworkPolicy` port ranges, `terraform/live/config.hcl` wildcard tunnel, and `config.alloy` case-insensitive token scrubbing.
