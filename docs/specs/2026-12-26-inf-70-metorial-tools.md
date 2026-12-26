# Give workspaces their project's Metorial tools

**Status:** Approved  
**Date:** 2026-12-26  
**Ticket:** [INF-70](https://linear.app/kotor/issue/INF-70/give-workspaces-their-projects-metorial-tools)

## Goal & Outcome

Every workspace pod gets one Streamable HTTP MCP server (`sofa`) in Pi that serves its project's Metorial Magic MCP endpoint—GitHub, Linear, Sentry, and any other configured integrations—alongside Sofa's own private factory tools, routed through an embedded Metorial Outpost inside `sofa-api`. Triage workspaces receive only the project's read-only endpoint; tasks and jobs receive its write endpoint (falling back to read-only).

Tokens stay strictly on their own side of the boundary: `SOFA_WORKSPACE_TOKEN` remains in `sofa-agent` memory inside the pod and never leaves `sofa-api`, while Metorial's Outpost credential and Magic MCP tokens remain inside `sofa-api` and never enter a workspace pod.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Embedded Node 26 Outpost (`apps/api/src/outpost.ts`):** mounts the nine pinned `@metorial-outpost/*@0.1.1` building blocks (excluding `@metorial-outpost/instance`, `@metorial-outpost/parent-adapter`, and `@metorial-outpost/status-page`) in-process inside `sofa-api` with Ed25519 registration, signed Outpost requests, manifest polling, `OutpostMcpAdapter`, `selectToolsUrl()`, per-endpoint token resolution (`METORIAL_MCP_TOKENS` + optional `METORIAL_MCP_TOKEN` default), strict startup validation, `AsyncLocalStorage` request context, session-ownership tracking, SSRF & outbound token guards, custom `undici` `Agent({ bodyTimeout: 0, headersTimeout: 120_000 })`, and timer-clean graceful shutdown.
  - **Front-door internal MCP route (`apps/api/src/internal-app.ts`, `main.ts`, `workspace-store.ts`):** `GET`/`POST`/`DELETE /internal/mcp` on `:8082` authenticates `Bearer <workspaceToken>` (`starting | running` only; rejects `prepare` and revoked tokens with `401`), enforces `mcp-session-id` ownership (`403 FORBIDDEN`), selects and validates the project's endpoint URL, resolves the endpoint's Metorial bearer token (`503 METORIAL_NOT_CONFIGURED` if missing), streams both `GET` and `POST` SSE responses without buffering, and aborts active streams immediately on `onWorkspaceRevoked` and `SIGTERM`.
  - **Private tool registry & middleware (`apps/api/src/private-tools.ts`):** extensible registry with explicit `CallToolResult` (text + image blocks for `INF-79` `phone_look`, `isError`, optional `structuredContent`) for `INF-72` (`sofa-workspaces`), `INF-76` (`workspace_propose`), and `INF-79` (`sofa-phones`). Caches listed tools per `${workspaceId}:${endpointUrl}` for 60 s (including empty maps), matches strictly by `${normalizedProviderSlug}_${def.name}` or unambiguous exact `def.name`, fails closed on cold-cache `tools/list` failure or > 10 pages, validates arguments and strips `operationInfo`, re-checks `ctx.signal.aborted` before calling `def.execute()`, short-circuits private calls locally, and writes one redacted audit log line per call.
  - **Workspace pod manifests & runtime (`apps/api/src/workspace-manifests.ts`, `packages/pod/src/{mcp-proxy.ts,dotfiles.ts,boot.ts,job.ts,sync.ts,commands.ts,agent.ts,bin/sofa-agent.ts,bin/boot.ts}`):** sets `SOFA_MCP_ENABLED=1` when Outpost is enabled and `selectToolsUrl()` is non-null; runs a loopback-only `node:http` proxy (`127.0.0.1:0`, `timeout: 0`) in `sofa-agent` streaming `/mcp` to `${SOFA_API_INTERNAL_URL}/internal/mcp` with `Authorization: Bearer ${SOFA_WORKSPACE_TOKEN}`; wires or cleans `mcpServers.sofa` in `~/.pi/agent/mcp.json` across `bootDotfiles()`, `Job`/`writeWorkspace()`, and `syncDotfiles()`; wires `AbortSignal` into `followCommands()` and `SIGTERM`/`SIGINT` shutdown into `sofa-agent`.
  - **Spec doc alignment (`docs/spec.md:246`, `docs/specs/2026-12-25-inf-72-project-desk.md`):** update both notes to record that Metorial tokens live in `Secret/sofa-metorial` (namespace `sofa`, mounted only on `sofa-api`), never in `project.secretName`.
- **In scope (`nat-e/klabs`):**
  - New `SopsSecret` `k8s/components/sofa/secrets/sofa-metorial.yaml` (in namespace `sofa`, listed in `k8s/components/sofa/kustomization.yaml`) holding `outpost-credential`, optional `mcp-tokens` (JSON slug-to-token map), and optional `mcp-token` (default bearer token).
  - Optional env vars `METORIAL_OUTPOST_CREDENTIAL`, `METORIAL_MCP_TOKENS`, and `METORIAL_MCP_TOKEN` (`optional: true`) on `Deployment/sofa-api`.
  - Verified no changes needed to `CiliumNetworkPolicy/sofa-api`, `CiliumNetworkPolicy/sofa-workspaces`, or `sofa-workspaces/rbac.yaml`.
- **Out of scope:**
  - Prisma schema migrations or `/v1` API / CLI changes: `Project.readToolsUrl` and `Project.writeToolsUrl` already exist in Postgres, `packages/contract`, `project-store.ts`, and `sofa project edit`.
  - `Project.deskToolsUrl` and the `sofa-workspaces` / `schedule_*` private tools (`INF-72`), `workspace_propose` (`INF-76`), and `sofa-phones` (`INF-79`)—each registers its handlers with `INF-70`'s `PrivateToolRegistry`.
  - Loading Metorial skills into Pi (`INF-71`)—builds directly on per-endpoint consumer-scoped Magic MCP tokens.
  - Metorial webhooks (`INF-75`).
  - Changes to Mac dotfiles (`chezmoi` already excludes encrypted `mcp.json` in pods via `--exclude=encrypted,scripts`).

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph pod ["Workspace Pod ws-&lt;id&gt; (ns: sofa-workspaces)"]
    PI["Pi (TUI / subagent / pi --print)\n~/.pi/agent/mcp.json -&gt; sofa"]
    AGENT["sofa-agent\nnode:http 127.0.0.1:&lt;ephemeral&gt;/mcp\nholds SOFA_WORKSPACE_TOKEN in memory"]
    PI -->|"Streamable HTTP (no token)"| AGENT
  end

  subgraph cp ["sofa-api (Node 26, ns: sofa)"]
    INT["internal-app.ts (:8082)\nGET / POST / DELETE /internal/mcp\n1. verify Bearer workspaceToken\n2. check mcp-session-id owner (403)\n3. select &amp; validate endpoint URL\n4. resolve slug token / default\n5. run inside AsyncLocalStorage"]
    OUT["outpost.ts (isolated Hono 4)\nOutpostAuth + OutpostMcpAdapter\nundici Agent (bodyTimeout: 0)\nredirect: error + hashToken guard"]
    REG["private-tools.ts\nPrivateToolRegistry + 60s cache\nkeyed by workspaceId:endpointUrl\nfail-closed + strip operationInfo"]
    HANDLERS["Registered private handlers\nINF-72 · INF-76 · INF-79"]
    INT -->|"in-process outpostApp.fetch()\nALS context (no x-sofa-* header)"| OUT
    OUT <-->|"mcpMiddleware"| REG
    REG -->|"listed private tool (local only)"| HANDLERS
  end

  PG[("Postgres 18\nWorkspace + Project tools URLs")]
  MET["Metorial Cloud\nMagic MCP Endpoints + Outpost API"]

  AGENT -->|"TCP 8082 (node:http, timeout: 0)\nAuthorization: Bearer workspaceToken"| INT
  INT -->|"authenticateWorkspace()"| PG
  OUT -->|"HTTPS 443 (non-private &amp; tools/list)\nAuthorization: Bearer &lt;endpoint token&gt;\n+ Outpost signature"| MET
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `apps/api/src/outpost.ts` | `selectToolsUrl()`, startup env validation, in-process Node 26 Outpost lifecycle (`OutpostAuth`, `createOutpostFetch`, manifest polling, `OutpostMcpAdapter`, `createOutpostProxy`), front-door `/internal/mcp` URL validation/SSRF check/per-slug token resolution/`AsyncLocalStorage` context/session ownership/streaming `GET`+`POST` abort wrapping, outbound `hashToken` guard, `undici` `Agent` with `bodyTimeout: 0`, background registration retry, timer-clean `close()` | Call `Bun.serve()`; store plaintext workspace tokens; forward `SOFA_WORKSPACE_TOKEN`, `x-sofa-*`, or an empty/mismatched token to Metorial; follow HTTP redirects; echo secrets in startup errors or logs; block `sofa-api` boot when Metorial is down |
| `apps/api/src/private-tools.ts` | Explicit `CallToolResult`, `PrivateToolRegistry`, `tools/list` observation + 60 s `${workspaceId}:${endpointUrl}` cache (including empty maps), local-`Map` cold-cache paginated `tools/list` refresh, strict `${normalizedProviderSlug}_${def.name}` or unambiguous `def.name` matching, fail-closed error on refresh failure/>10 pages, arg validation & `operationInfo` stripping, `ctx.signal.aborted` re-check, redacted audit logging | Use slugless `tool.title` fallback; forward candidate private tool calls on cold-cache failure; answer a tool Metorial did not list for that endpoint; forward a matched private tool call upstream; log tool args, results, prompts, or tokens |
| `apps/api/src/internal-app.ts` & `main.ts` | Mounting `GET`/`POST`/`DELETE /internal/mcp` behind workspace auth (after `/git-credential`, so `prepare` tokens get `401`), `requestTimeout = 0` on `internalServer`, calling `outpost.revokeWorkspace()` in `onWorkspaceRevoked`, calling `outpost.close()` before `closeServer(internalServer)` on `SIGTERM` | Expose `/internal/mcp` on `:8080` or `:8081`; mount `ALL /internal/mcp` |
| `apps/api/src/workspace-store.ts` | Extending `AuthenticatedWorkspace` with `projectId`, `workspaceName`, `readToolsUrl`, and `writeToolsUrl` (keeping existing `tokenHash`) | Return `prepare` tokens or revoked (`sleeping`/`asleep`/`failed`/`archived`) workspaces |
| `apps/api/src/workspace-manifests.ts` | Importing `selectToolsUrl()` from `./outpost.ts` and setting `SOFA_MCP_ENABLED=1` on `workspace` container env only when `runtime.outpostEnabled && selectToolsUrl(project, workspace.kind) !== null` | Export `selectToolsUrl()` (owned by `outpost.ts`); inject any Metorial URL or token into pod env |
| `packages/pod/src/mcp-proxy.ts`, `commands.ts`, `agent.ts`, `bin/sofa-agent.ts` | Loopback-only `node:http` proxy (`127.0.0.1:0`, `timeout: 0`) streaming `GET`/`POST`/`DELETE /mcp` to `${SOFA_API_INTERNAL_URL}/internal/mcp` with `Authorization: Bearer ${SOFA_WORKSPACE_TOKEN}`, writing `/tmp/sofa-mcp.url`, `AbortSignal` in `followCommands()`, and `SIGTERM`/`SIGINT` graceful shutdown | Use undici `fetch` for proxying; listen on `0.0.0.0` or pod IP; write `SOFA_WORKSPACE_TOKEN` to disk or logs; buffer SSE streams; hang past K8s 30 s grace period |
| `packages/pod/src/dotfiles.ts`, `boot.ts`, `job.ts`, `sync.ts`, `bin/boot.ts` | `mkdirSync` in `updateJson()`, non-fatal `wireMcpConfig()` (no-op on `null` when absent/unconfigured), threading `mcpUrl` through `SetUpOptions` and `JobOptions` (`writeWorkspace()`), deleting stale `/tmp/sofa-mcp.url` in `bin/boot.ts` before spawning `sofa-agent` | Put any token in `mcp.json`; throw on corrupt `mcp.json`; create empty `mcp.json` when `mcpUrl === null`; leave stale `sofa` entries when tools URLs are removed |
| `klabs/k8s/components/sofa/` | `SopsSecret/sofa-metorial` in namespace `sofa` and optional env wiring on `Deployment/sofa-api` | Grant `sofa-api` RBAC on `secrets`, or mount `sofa-metorial` into workspace pods |

**Dependency direction:** `apps/api/src/workspace-manifests.ts` imports `selectToolsUrl()` from `./outpost.ts` (never vice versa). `apps/api` and `packages/pod` share only `packages/contract` (zero changes required in `packages/contract` or `apps/cli`). Future private tool modules (`INF-72`, `INF-76`, `INF-79`) depend only on `PrivateToolRegistry` and `CallToolResult` in `apps/api/src/private-tools.ts`.

## Data Model & Interfaces

### 1. Endpoint Selection & `AuthenticatedWorkspace`

No database migration is needed: `Project.readToolsUrl` and `Project.writeToolsUrl` already exist in `apps/api/src/prisma/contract.prisma` and `packages/contract/src/project.ts`.

`selectToolsUrl(project, kind)` lives in `apps/api/src/outpost.ts` and is imported by `workspace-manifests.ts` (to set `SOFA_MCP_ENABLED`) and used by `outpost.ts` (to route `/internal/mcp`):

```ts
export interface ProjectToolsUrls {
  readToolsUrl: string | null;
  writeToolsUrl: string | null;
  /** Added by INF-72; optional here so INF-72 drops in without changing INF-70. */
  deskToolsUrl?: string | null;
}

export function selectToolsUrl(project: ProjectToolsUrls, kind: WorkspaceKind): string | null {
  switch (kind) {
    case 'triage':
      return project.readToolsUrl;
    case 'desk':
      return project.deskToolsUrl ?? project.writeToolsUrl ?? project.readToolsUrl;
    case 'task':
    case 'job':
      return project.writeToolsUrl ?? project.readToolsUrl;
  }
}
```

`authenticateWorkspace()` in `apps/api/src/workspace-store.ts` extends `AuthenticatedWorkspace` (which already carries `tokenHash: string`) with:
- `projectId: string` (also needed by `INF-72`, `INF-76`, and `INF-79`)
- `workspaceName: string` (for audit logs and private tool context)
- `readToolsUrl: string | null`
- `writeToolsUrl: string | null`

Auth remains strictly `SERVING_STATES` (`starting` | `running`) with constant-time SHA-256 token comparison (`isSameToken`). Any `prepare` token or `sleeping`, `asleep`, `failed`, or `archived` workspace receives `401 UNAUTHORIZED`.

### 2. In-Process Node 26 Outpost (`apps/api/src/outpost.ts`)

**Verified package dependencies & Hono isolation:** Inspecting `@metorial/mcp-proxy@0.1.1` shows that only `@metorial-outpost/instance@0.1.1` (`dist/index.js:242`) calls `Bun.serve(...)`. Every layer beneath it ships compiled ESM (`./dist/index.js` + `./dist/index.d.ts`) and runs on standard Node 26 + Web Fetch + Hono. `apps/api/package.json` pins the exact nine direct packages (excluding `@metorial-outpost/instance`, `@metorial-outpost/parent-adapter`, and `@metorial-outpost/status-page`):
- `@metorial-outpost/auth@0.1.1`
- `@metorial-outpost/cache-local@0.1.1`
- `@metorial-outpost/credential-envelope@0.1.1`
- `@metorial-outpost/fetch@0.1.1`
- `@metorial-outpost/logger@0.1.1`
- `@metorial-outpost/mcp@0.1.1`
- `@metorial-outpost/mcp-adapter@0.1.1`
- `@metorial-outpost/proxy@0.1.1`
- `@metorial-outpost/tokens@0.1.1`
- Plus `undici` for the custom outbound `Agent` (`bodyTimeout: 0, headersTimeout: 120_000`).

Because `@metorial-outpost/proxy@0.1.1` and `@metorial-outpost/mcp-adapter@0.1.1` depend on `hono@^4.10.6` while `apps/api` uses `hono@5.0.5`, the Outpost's Hono 4 instance is kept strictly isolated behind the Web Fetch boundary (`outpostApp.fetch(Request)`) and never mounted with `app.route()`.

1. **Configuration & startup validation (matching `github.ts` & `alerts.ts`):**
   - Verified in Metorial docs (`metorial-magic-mcp/references/resources.md`): a Magic MCP token (`metorial_mmcp_...`) binds to **at most one Magic MCP endpoint** (and exposes consumer-scoped `INF-71` skills), whereas an instance API key (`metorial_sk_...`) works across endpoints (without consumer-scoped skills). `sofa-api` supports both:
     - `METORIAL_OUTPOST_CREDENTIAL`: Metorial Outpost credential (`metorial_op_...` / `OutpostCredentialEnvelope`).
     - `METORIAL_MCP_TOKENS` (optional): JSON object mapping endpoint slug -> Magic MCP token (e.g. `{"watch-club-read":"metorial_mmcp_...","watch-club-write":"metorial_mmcp_..."}`).
     - `METORIAL_MCP_TOKEN` (optional): default/fallback bearer token (for single-endpoint setups or an instance API key `metorial_sk_...`).
     - `SOFA_METORIAL_UPSTREAM_URL` (optional): overrides the Metorial upstream origin from the credential envelope (for tests against a local fake Metorial server). Must be `https:`, except `http:` is permitted **only** for loopback hosts (`127.0.0.1`, `localhost`, `[::1]`). Any other `http:` URL throws at startup.
   - **Startup validation rules (never echo credential or token values in error messages):**
     - If `METORIAL_OUTPOST_CREDENTIAL`, `METORIAL_MCP_TOKENS`, and `METORIAL_MCP_TOKEN` are ALL unset/empty -> return `null` (Outpost disabled; log one `info` line; `SOFA_MCP_ENABLED` omitted from pods; `/internal/mcp` returns `503 METORIAL_NOT_CONFIGURED`).
     - If `METORIAL_OUTPOST_CREDENTIAL` is set without at least one usable token (neither `METORIAL_MCP_TOKEN` nor a non-empty `METORIAL_MCP_TOKENS` object), OR either token variable is set without `METORIAL_OUTPOST_CREDENTIAL` -> throw a redacted startup `Error`.
     - If `METORIAL_MCP_TOKENS` is set and is not valid JSON, not a plain non-empty object, has empty/whitespace slug keys, or has non-string/empty values -> throw a redacted startup `Error`.
     - If `METORIAL_OUTPOST_CREDENTIAL`, `METORIAL_MCP_TOKEN`, or any value in `METORIAL_MCP_TOKENS` contains whitespace or control characters (must match `/^[\x21-\x7e]+$/`) -> throw a redacted startup `Error`.
2. **Startup & resilience (non-blocking, read-only rootfs safe):**
   - Uses `OutpostAuth`'s default `MemoryInstanceCredentialStore` (zero filesystem writes—verified with `HOME=/nonexistent` and `readOnlyRootFilesystem: true`).
   - Runs `auth.ensureRegistered({ services: [{ id: adapter.name, version: adapter.version, capabilities: adapter.capabilities }] })` and then a small manifest poll of its own (every 60 s; only the forbidden `@metorial-outpost/instance` exports `startManifestFetcher`) asynchronously after `sofa-api` binds its ports, retrying with capped exponential backoff (`2s -> 60s`) if Metorial Cloud is transiently unreachable. A Metorial outage never blocks `/readyz`, SSH attach, schedules, previews, or GitHub credentials.
   - Until registration completes, `/internal/mcp` returns `503 TOOLS_UNAVAILABLE` (which Pi's MCP client retries automatically).
   - Mounts `OutpostMcpAdapter` ONLY (no `OutpostParentAdapter` — equivalent to `parent: false`), with `middleware: [privateToolsMiddleware]` and `middlewareTimeoutMs: 0`, wrapped by `createOutpostProxy({ adapters })`.
3. **Outbound `fetch` wrapper (streaming, SSRF, & token guard):**
   - Wraps `globalThis.fetch` passed to `OutpostAuth`, `createOutpostFetch`, and `OutpostMcpAdapter`:
     - Uses a dedicated `undici` `Agent({ bodyTimeout: 0, headersTimeout: 120_000 })` (or a `node:http`/`node:https` `timeout: 0` streaming transport for SSE) so idle SSE `GET` streams to Metorial Cloud do not drop after Node 26's 5-minute default `bodyTimeout`.
     - **Relays the events of a `POST` SSE answer as they come**, around `OutpostMcpAdapter`, which keeps them until the reply, and passes the request's abort signal upstream, which the adapter doesn't do for a `POST`. The events of Sofa's own cold-cache `tools/list` never reach the client.
     - **Reports a refused message that has no reply:** if Metorial answers a notification with `401`, `403` or `5xx`, the client gets `502 TOOLS_UPSTREAM_ERROR`, where the adapter would answer `202`.
     - **Refuses a `POST` body that is not a single JSON-RPC message** (a batch or malformed JSON) with `400 VALIDATION_ERROR`, before the adapter gets it: the adapter would forward it without asking the middleware, and leak the arguments of private tools.
     - Passes `redirect: 'error'` on every outbound request so an upstream `3xx` cannot redirect a Metorial bearer token to another host.
     - Strips every `x-sofa-*` header before any request leaves `sofa-api`.
     - **Hashed workspace-token guard (zero plaintext storage):** tracks active in-flight workspace `tokenHash`es (`Map<string, number>` reference count using `workspace.tokenHash`). On every outbound request, if `authorization` carries `Bearer <value>`, computes `hashToken(value)` and refuses/throws if it matches any active in-flight workspace `tokenHash`.
4. **Graceful shutdown & workspace revocation:**
   - `outpost.revokeWorkspace(workspaceId)` (called from `onWorkspaceRevoked` in `main.ts`) aborts every active `/internal/mcp` `AbortController` for that workspace (immediately closing both `GET` and streaming `POST` responses), evicts its entries from `sessionOwners`, and clears its entries from the private-tool cache.
   - `outpost.close()` (called in `main.ts` `shutDown()` right beside `syncs.close()`, **before** `closeServer(internalServer)`):
     - Sets `isClosing = true` so any new `/internal/mcp` request immediately receives `503 TOOLS_UNAVAILABLE` with `Connection: close`.
     - Stops the registration retry timer, stops `manifestFetcher`, calls `adapter.stop?.()`, stops any internal timers owned by `@metorial-outpost/*` caches/tokens, aborts all active `/internal/mcp` streams (immediately terminating wrapped `Response.body` streams so `internalServer.close()` resolves promptly), and closes the outbound `undici` `Agent` (`await dispatcher.close()`).
   - `internalServer` in `main.ts` is created with `{ requestTimeout: 0, headersTimeout: 15_000 }` (matching `publicServer`) so Node 26's default 5-minute `requestTimeout` never terminates long-lived MCP SSE streams.

### 3. Front-Door Route (`GET`/`POST`/`DELETE /internal/mcp` on `:8082`)

Mounted inside `createInternalApp()` strictly with `routes.on(['GET', 'POST', 'DELETE'], '/mcp', ...)` (since `internal-app.ts` mounts `routes` at `/internal`) **after** the existing `authenticateWorkspace` middleware (so `:8080` and `:8081` return `404`, `prepare` tokens get `401`, and unsupported HTTP methods return `404`):

| Method & Path | Auth | Behavior | Error responses |
| --- | --- | --- | --- |
| `POST /internal/mcp` | `Bearer <workspaceToken>` (`starting \| running`) | JSON-RPC requests & notifications (`initialize`, `tools/list`, `tools/call`, `resources/*`, etc.); streams JSON or `text/event-stream` SSE response without buffering; aborts cleanly on disconnect, revocation, or shutdown | `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `403 FORBIDDEN`, `404 TOOLS_NOT_CONFIGURED`, `404 NOT_FOUND` (Metorial no longer knows the MCP session), `422 INVALID_TOOLS_URL`, `502 TOOLS_UPSTREAM_ERROR`, `503 METORIAL_NOT_CONFIGURED \| TOOLS_UNAVAILABLE` |
| `GET /internal/mcp` | `Bearer <workspaceToken>` (`starting \| running`) | Streamable HTTP SSE broadcast stream; omits `body`/`duplex`; streams directly without buffering; aborts immediately on disconnect, `onWorkspaceRevoked`, or `SIGTERM` | Same |
| `DELETE /internal/mcp` | `Bearer <workspaceToken>` (`starting \| running`) | Terminates MCP session upstream; omits `body`/`duplex`; evicts session from `sessionOwners` | Same |

**Request validation, session isolation & streaming (exact steps per request):**
1. Check `outpost`:
   - If `null` -> `503 METORIAL_NOT_CONFIGURED`.
   - If `outpost.isClosing` -> `503 TOOLS_UNAVAILABLE` with header `Connection: close`.
   - If registration is not yet complete -> `503 TOOLS_UNAVAILABLE`.
2. Resolve `endpointUrl = selectToolsUrl(workspace, workspace.kind)`. If `null` -> `404 TOOLS_NOT_CONFIGURED`.
3. **Validate raw `endpointUrl` BEFORE `URL.parse()` (SSRF guard):**
   - Reject any raw string containing whitespace, control characters (`[\s\p{Cc}]`), backslashes (`\`), fragments (`#`), percent-encoded path traversal/separators (`%2e`, `%2f`, `%5c`, case-insensitive), or raw dot path segments (`/(?:\.\.?)(?:/|\?|$)` on the raw path before `URL.parse()`, which would otherwise normalize `..` away).
   - Parse with `URL.parse(endpointUrl)`. Reject if parsing fails, if `username !== ''` or `password !== ''`, or if `url.protocol` does not match the allowed scheme (`https:`, or `http:` solely when `SOFA_METORIAL_UPSTREAM_URL` is a loopback test URL).
   - Require `url.origin === outpost.upstreamOrigin` (default `https://api.metorial.com`, or the origin of `SOFA_METORIAL_UPSTREAM_URL` / credential envelope).
   - Require `url.pathname` to match Metorial's endpoint contract:
     - `/connect/magic/<slug>` (plus optional subpaths), or `/connect/(mcp|portal|plugin)/...`, with zero empty `//` or `..` segments.
   - Any failure returns `422 INVALID_TOOLS_URL` without logging query strings or ever sending a Metorial token upstream.
4. **Resolve Metorial bearer token for this endpoint:**
   - Extract the endpoint slug from `/connect/magic/<slug>` (or `null` for non-magic paths).
   - Compute `token = (slug ? endpointTokens.get(slug) : undefined) ?? defaultToken`.
   - If `!token`, return `503 METORIAL_NOT_CONFIGURED` (never sending an empty or mismatched token upstream).
5. **Enforce `mcp-session-id` ownership (cross-workspace hijack protection):**
   - Maintain a bounded `sessionOwners: Map<string, { workspaceId: string; endpointUrl: string }>` (max `2_000` entries, oldest evicted; entries evicted on `DELETE /internal/mcp` and `revokeWorkspace(workspaceId)`).
   - If the incoming request carries `mcp-session-id`: look up its owner. If an owner exists and `owner.workspaceId !== workspace.id || owner.endpointUrl !== canonicalEndpointUrl`, immediately return `403 FORBIDDEN` without forwarding.
   - When an upstream response carries `mcp-session-id` (e.g. `initialize`), record `sessionOwners.set(sessionId, { workspaceId: workspace.id, endpointUrl: canonicalEndpointUrl })`. On `DELETE /internal/mcp`, delete that `sessionId` from `sessionOwners`.
6. **Bind request context with `AsyncLocalStorage` & stream-scoped abort handles:**
   - Create a per-request `AbortController` registered in `activeStreams: Map<workspaceId, Set<AbortController>>` and linked with `c.req.raw.signal` via `AbortSignal.any(...)`. Increment `workspace.tokenHash` refcount in the active-hash set.
   - Build a rewritten `Request` targeting `http://outpost.local${url.pathname}${url.search}`:
     - Preserve only safe end-to-end client headers (`accept`, `content-type`, `mcp-session-id`, `mcp-protocol-version`, `last-event-id`); strip hop-by-hop headers, `authorization`, and any incoming `x-sofa-*`.
     - Set `authorization: Bearer ${token}`.
     - Pass `body: c.req.raw.body` and `duplex: 'half'` **only when `method === 'POST'`** (never on `GET` or `DELETE`, avoiding Node 26 `TypeError`).
     - Pass the linked `AbortSignal`.
   - Execute `const res = await mcpRequestContext.run({ workspace, endpointUrl: canonicalEndpointUrl, signal }, () => outpostApp.fetch(rewrittenRequest))` using Node 26 `AsyncLocalStorage` (eliminating `x-sofa-req` completely; a request-scoped `WeakMap`/`Map` fallback is used only if an Outpost internal boundary ever drops ALS propagation, verified by test).
   - If `res.body` is present (for **both** `POST` SSE/streaming responses and `GET` SSE streams), wrap `res.body` in a streaming `ReadableStream` that:
     - Forwards chunks immediately without buffering.
     - Listens to `revocationController.signal` to cancel the upstream reader and close/error the downstream stream immediately on `revokeWorkspace()` or `outpost.close()`.
     - Releases the `activeStreams` handle and decrements the `tokenHash` refcount ONLY when the stream finishes, errors, or cancels (never prematurely in the handler's `finally` while a `POST` or `GET` SSE stream is still open!).
   - If `res.body` is `null` or `outpostApp.fetch()` throws, clean up immediately in `finally`.

### 4. Private Tool Registry & Middleware (`apps/api/src/private-tools.ts`)

```ts
export type ToolContentBlock =
  | {type: 'text'; text: string}
  | {type: 'image'; data: string; mimeType: string};

export interface CallToolResult {
  content: ToolContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface PrivateToolContext {
  workspaceId: string;
  workspaceName: string;
  projectId: string;
  projectName: string;
  kind: WorkspaceKind;
  signal: AbortSignal;
}

export interface PrivateToolDefinition {
  /** Raw unprefixed tool name declared in the Metorial custom provider (e.g. `workspace_list`). */
  name: string;
  /** Custom provider slug in Metorial (e.g. `sofa-workspaces`, `sofa-phones`). */
  providerSlug: string;
  /** Runs locally in sofa-api. Receives validated plain-object args with `operationInfo` stripped. */
  execute: (args: Record<string, unknown>, ctx: PrivateToolContext) => Promise<CallToolResult>;
}
```

```mermaid
sequenceDiagram
  participant PI as Pi (in pod)
  participant OUT as sofa-api (Outpost + Middleware)
  participant MET as Metorial Cloud
  participant LOC as Local Private Handler

  Note over PI,MET: 1. Discovery (tools/list)
  PI->>OUT: POST /internal/mcp (tools/list)
  OUT->>MET: tools/list (Bearer &lt;endpoint token&gt;, no x-sofa-*)
  MET-->>OUT: tools: [github_*, sofa_workspaces_workspace_list]
  OUT->>OUT: cache matched private tools (or empty Map) by workspaceId:endpointUrl, TTL 60s
  OUT-->>PI: full merged tool list

  Note over PI,LOC: 2. Private tool call (short-circuited locally, fail-closed)
  PI->>OUT: POST /internal/mcp (tools/call sofa_workspaces_workspace_list)
  alt cache miss &amp; candidate private tool name
    OUT->>MET: synthetic paginated tools/list into isolated local Map (max 10 pages)
    alt 5xx / timeout / &gt; 10 pages
      OUT-->>PI: local error (isError: true, "Unable to verify tool permissions") — NEVER forwards!
    else succeeded
      MET-->>OUT: commit local Map to workspaceId:endpointUrl cache (TTL 60s)
    end
  end
  alt listed for this workspaceId:endpointUrl
    OUT->>OUT: validate args object (default {}), strip operationInfo, check ctx.signal.aborted
    OUT->>LOC: execute(cleanArgs, { workspaceId, projectId, kind, signal })
    LOC-->>OUT: CallToolResult
    OUT->>OUT: audit log { workspaceId, projectId, kind, tool, listedName, durationMs, ok: !result.isError }
    OUT-->>PI: JSON-RPC result (0 bytes sent to Metorial)
  else confirmed absent / filtered out in Metorial
    OUT->>MET: forward tools/call
    MET-->>OUT: tool not found / error
    OUT-->>PI: error
  end

  Note over PI,MET: 3. External tool call (e.g. GitHub / Linear / Sentry)
  PI->>OUT: POST /internal/mcp (tools/call github_get_pull_request)
  OUT->>MET: forward tools/call
  MET-->>OUT: CallToolResult
  OUT-->>PI: CallToolResult
```

**Matching, caching, & fail-closed rules:**
- **Strict name matching (no slugless `tool.title` fallback):**
  - Define `normalizeProviderSlug(slug) = slug.replaceAll(/[^a-zA-Z0-9_]/g, '_')` (matching Metorial's verified `<provider_slug_underscored>_<tool_name>` format).
  - A listed tool's `name` matches a registered `PrivateToolDefinition` `def` ONLY if:
    1. `listedName === `${normalizeProviderSlug(def.providerSlug)}_${def.name}``, OR
    2. `listedName === def.name` when `def.name` is unambiguous across all registered private tools (single-provider endpoint without prefix).
  - Registry rejects duplicate `(providerSlug, name)` registrations at startup.
- **Cache keying, isolation, & bounds:**
  - Committed cache is keyed strictly by `${workspaceId}:${endpointUrl}` (NOT per-HTTP-request `connectionId`), `TTL = 60_000 ms`, max `500` entries (oldest evicted), cleared for `workspaceId` on `revokeWorkspace(workspaceId)`.
  - **Cache empty maps:** if an endpoint lists zero private tools, still store an empty `Map` for 60 s so subsequent calls don't trigger repeated `tools/list` refreshes.
  - **Concurrent-tab isolation:** cold-cache synthetic `tools/list` pagination accumulates into a local `Map` scoped strictly to that invocation and commits atomically on completion (`!nextCursor`). Passive client-paginated `tools/list` accumulates per `(workspaceId, endpointUrl, sessionId)` (or commits immediately when `!cursor && !nextCursor`), preventing interleaved tabs from corrupting each other's tool list.
- **Fail-closed cold-cache refresh:**
  - When `tools/call` arrives with no fresh cache entry AND `params.name` is a candidate private tool (matches any registered `${normalizeProviderSlug(def.providerSlug)}_${def.name}` or unambiguous `def.name`), middleware runs a synthetic paginated `tools/list` into an isolated local `Map` (safety cap: 10 pages). Its 10 s limit also ends the request to Metorial.
  - If that `tools/list` fails (5xx, timeout, network/transport error, malformed response) OR exceeds 10 pages -> **fail closed**: return a local MCP error (`{ content: [{ type: 'text', text: 'Unable to verify tool permissions' }], isError: true }`) and **never** forward the candidate private tool call (or its arguments) to Metorial Cloud.
  - Non-candidate external tool names (`github_*`, etc.) skip the refresh and forward directly.
- **Input hygiene, abort re-check, & audit logging:**
  - Validate `params.arguments`: treat `undefined` as `{}`; reject non-plain-object values (`null`, arrays, primitives) with `{ content: [{ type: 'text', text: 'Invalid tool arguments: expected an object' }], isError: true }`.
  - Strip Metorial's injected `operationInfo` key (`const {operationInfo: _ignored, ...cleanArgs} = rawArgs`) before calling `def.execute()`.
  - Re-check `ctx.signal.aborted` immediately before calling `def.execute()`; if aborted, return an error without executing the handler.
  - Emit exactly one structured audit log line per call:
    `log.info('Private tool call', { workspaceId, projectId, kind, tool: def.name, listedName, durationMs, ok: !result.isError })`
    — never arguments, results, prompts, messages, or tokens. Unhandled exceptions in a handler are caught, logged by `{ name, code }` only, and returned as `{ content: [{ type: 'text', text: 'Tool execution failed' }], isError: true }`.

### 5. Workspace Pod Wiring (`packages/pod` & `workspace-manifests.ts`)

1. **Pod manifest (`apps/api/src/workspace-manifests.ts`):**
   - Imports `selectToolsUrl()` from `./outpost.ts`.
   - `WorkspaceRuntime` gets `outpostEnabled: boolean` (derived in `main.ts` from `outpost !== null`).
   - In `buildPod()`, set `SOFA_MCP_ENABLED: '1'` on the `workspace` container env when `runtime.outpostEnabled && selectToolsUrl(project, workspace.kind) !== null`. Omit it otherwise. No Metorial URL or token is ever placed in the pod manifest.
2. **Loopback MCP proxy in `sofa-agent` (`packages/pod/src/mcp-proxy.ts`, `commands.ts`, `agent.ts`, `bin/sofa-agent.ts`):**
   - Implemented with `node:http` (`http.request` / `https.request` with `timeout: 0`, matching `apps/api/src/public-server.ts`) — NOT undici `fetch`, avoiding Node 26's 5-minute default `bodyTimeout` on idle SSE `GET` streams and avoiding `body`/`duplex` `TypeError` on `GET`.
   - When `env.SOFA_MCP_ENABLED === '1'`, `sofa-agent` starts the proxy bound strictly to `127.0.0.1:0`, sets `server.requestTimeout = 0` and `server.headersTimeout = 15_000`, and writes `http://127.0.0.1:${port}/mcp` to `/tmp/sofa-mcp.url` (mode `0600`) **before** `agent.listen()` creates `/tmp/sofa-agent.sock`.
   - Accepts only path `/mcp` with methods `GET`, `POST`, `DELETE` (`404`/`405` otherwise); strips any client `authorization` and hop-by-hop headers; injects `authorization: Bearer ${token}`; streams request bodies only on `POST` and pipes upstream responses directly with `res.flushHeaders()` so SSE events arrive immediately.
   - **Clean pod shutdown (`SIGTERM`/`SIGINT`):**
     - Add optional `signal?: AbortSignal` to `followCommands()` (`packages/pod/src/commands.ts`) and `fetchAsWorkspace()` (`packages/pod/src/agent.ts`), passing `signal` into both HTTP requests and retry `sleep()`.
     - Wire `SIGTERM` and `SIGINT` handlers in `packages/pod/src/bin/sofa-agent.ts` to abort `followCommands`, close `mcpProxy` (destroying active upstream/downstream sockets), and close `agent` so `bin/boot.ts` shuts down cleanly well inside Kubernetes's 30 s termination grace period.
3. **`mcp.json` management & boot/job wiring (`packages/pod/src/dotfiles.ts`, `boot.ts`, `job.ts`, `sync.ts`, `bin/boot.ts`):**
   - In `packages/pod/src/dotfiles.ts`:
     - Update `updateJson(path, ...)` to call `mkdirSync(dirname(path), { recursive: true })` before `writeFileSync()`.
     - Add `wireMcpConfig(home: string, mcpUrl: string | null)`:
       - Wrapped in `try/catch` that logs and continues on corrupt/unparseable `mcp.json` (matching `wireBakedPiRuntime()`), so boot and `syncDotfiles()`'s `finally` never throw.
       - When `mcpUrl !== null`: sets `mcpServers.sofa = { url: mcpUrl }` (preserving other `mcpServers` entries and Pi's default `codemode` exposure).
       - When `mcpUrl === null`: strict no-op if `~/.pi/agent/mcp.json` does not exist or does not have `mcpServers.sofa`; otherwise deletes `mcpServers.sofa` and writes the file back.
   - Thread `mcpUrl?: string | null` through:
     - `SetUpOptions` (`packages/pod/src/boot.ts`) -> `writeWorkspace()` -> `bootDotfiles({ home, repoUrl, bakedPiPath, mcpUrl })`.
     - `JobOptions` (`packages/pod/src/job.ts`) -> `writeWorkspace(..., { chezmoiRepo, paths, mcpUrl })`. (`bin/boot.ts` runs `job` via `runJob()` -> `new Job(jobConfig, { chezmoiRepo, mcpUrl })`; `triage` will share `writeWorkspace()` automatically once `INF-75` lands.)
     - `SyncWorkspaceOptions` (`packages/pod/src/sync.ts`) -> `syncDotfiles({ home, repoUrl, mcpUrl })` inside its `finally` block right beside `linkPiBridge(home)`.
   - In `packages/pod/src/bin/boot.ts`:
     - Delete stale `/tmp/sofa-mcp.url` alongside `SOCKET_PATH` (`rmSync(MCP_URL_PATH, { force: true })`) before spawning `sofa-agent`.
     - Read `/tmp/sofa-mcp.url` when `env.SOFA_MCP_ENABLED === '1'` (else `null`) and pass `mcpUrl` into both `runJob()` and `startWorkspace()`.
   - `packages/pod/src/bin/sofa-agent.ts` passes its own bound `mcpUrl` directly into `syncWorkspace(...)`.

### 6. `klabs` Manifests (`nat-e/klabs`)

1. **`k8s/components/sofa/secrets/sofa-metorial.yaml`** (new `SopsSecret` in namespace `sofa`, `sync-wave: "-1"`, added to `k8s/components/sofa/kustomization.yaml`):
   - Creates `Secret/sofa-metorial` in namespace `sofa` (mounted **only** on `Deployment/sofa-api`, never in `project.secretName` or `sofa-workspaces`) with keys:
     - `outpost-credential`: Metorial Outpost credential (`metorial_op_...`)
     - `mcp-tokens` (optional): JSON map of endpoint slug -> Magic MCP token (`{"<slug>":"metorial_mmcp_..."}`)
     - `mcp-token` (optional): default/fallback bearer token (`metorial_mmcp_...` or `metorial_sk_...`)
2. **`k8s/components/sofa/deployment_api.yaml`**:
   - Add three optional env vars on container `sofa-api` (matching `SOFA_NTFY_URL` / `SOFA_NTFY_TOKEN` convention):
     ```yaml
     - name: METORIAL_OUTPOST_CREDENTIAL
       valueFrom:
         secretKeyRef:
           name: sofa-metorial
           key: outpost-credential
           optional: true
     - name: METORIAL_MCP_TOKENS
       valueFrom:
         secretKeyRef:
           name: sofa-metorial
           key: mcp-tokens
           optional: true
     - name: METORIAL_MCP_TOKEN
       valueFrom:
         secretKeyRef:
           name: sofa-metorial
           key: mcp-token
           optional: true
     ```
3. **Network policy & RBAC (verified, no changes required):**
   - `CiliumNetworkPolicy/sofa-api` already permits ingress TCP `8082` from `sofa-workspaces` and egress TCP `443` to public internet.
   - `CiliumNetworkPolicy/sofa-workspaces` already permits egress TCP `8082` to `sofa-api`.
   - `sofa-workspaces/rbac.yaml` remains limited to `pods` and `persistentvolumeclaims` (zero `secrets` access).

## Failure Modes & Security Invariants

| Scenario | Enforced Behavior |
| --- | --- |
| Workspace token revoked (sleep, crash, or `sofa rm`) or `prepare` token used on `/internal/mcp` | `authenticateWorkspace` rejects new calls with `401`; `onWorkspaceRevoked` aborts open `GET` and streaming `POST` responses immediately, evicts `sessionOwners`, and clears the workspace's private-tool cache. |
| Cross-workspace or cross-endpoint `mcp-session-id` replay/hijack | `sessionOwners` rejects any request whose `mcp-session-id` belongs to another workspace or endpoint with `403 FORBIDDEN` before forwarding upstream. |
| Workspace token leakage toward Metorial or pod disk | `SOFA_WORKSPACE_TOKEN` exists only in `sofa-agent` memory (never in `mcp.json`). Front-door swaps `Authorization` before `outpostApp.fetch()`, strips `x-sofa-*`, and the outbound `fetch` wrapper checks `hashToken(outboundBearer)` against active workspace `tokenHash`es (never storing plaintext workspace tokens). |
| Untrusted pod code tries to steal Metorial credentials or tokens | `Secret/sofa-metorial` lives strictly in namespace `sofa` and is mounted only on `Deployment/sofa-api` (never `project.secretName` or `sofa-workspaces`). |
| Misconfigured endpoint URL or upstream redirect (SSRF / token exfiltration) | Raw URL string is validated before `URL.parse()` (rejecting whitespace, control chars, `\`, `%2e`/`%2f`/`%5c`, `..`, credentials, fragments), matched against `outpost.upstreamOrigin` and `/connect/(magic\|mcp\|portal\|plugin)/...` (`422 INVALID_TOOLS_URL`), and outbound `fetch` sets `redirect: 'error'`. Query strings are never logged. |
| Endpoint slug has no matching token in `METORIAL_MCP_TOKENS` and no `METORIAL_MCP_TOKEN` default | `/internal/mcp` returns `503 METORIAL_NOT_CONFIGURED` without sending an empty or wrong token upstream. |
| Partial or malformed Metorial env config at startup | `createOutpost()` throws a redacted startup error (never echoing credential/token values) matching `github.ts` and `alerts.ts`. Non-loopback `http:` `SOFA_METORIAL_UPSTREAM_URL` also throws at startup. |
| Triage workspace attempts write tools | `selectToolsUrl(project, 'triage')` selects `readToolsUrl` exclusively (never falling back to `writeToolsUrl`). |
| Cold-cache `tools/list` fails (5xx, timeout) or exceeds 10 pages on a candidate private tool call | Fails closed: returns local MCP error (`isError: true`, `"Unable to verify tool permissions"`) and NEVER forwards candidate private tool calls or their arguments to Metorial Cloud. |
| Agent calls a private tool confirmed absent/filtered out in Metorial | Middleware sees the cached `${workspaceId}:${endpointUrl}` map lacks the tool and forwards to Metorial, which refuses it. |
| Workspace revoked during cold-cache `tools/list` refresh | Middleware re-checks `ctx.signal.aborted` immediately before calling `def.execute()` and aborts without running the handler. |
| Metorial injects `operationInfo` or client omits/malforms `params.arguments` | Omitted `arguments` defaults to `{}`; non-object `arguments` returns `isError: true`; `operationInfo` is stripped before `def.execute()`. |
| Metorial Cloud unreachable at `sofa-api` startup or `readOnlyRootFilesystem: true` | `MemoryInstanceCredentialStore` writes zero files; registration retries asynchronously with backoff while `sofa-api` stays Ready (`503 TOOLS_UNAVAILABLE` until registered). |
| Idle SSE `GET` stream exceeds 5 minutes | `internalServer` (`requestTimeout: 0`), `outpost.ts` (`undici` `Agent` with `bodyTimeout: 0`), and `packages/pod/src/mcp-proxy.ts` (`node:http` with `timeout: 0`) all avoid Node 26's 5-minute body/request timeouts. |
| `SIGTERM` on `sofa-api` or workspace pod | `sofa-api`: `outpost.close()` marks closing (`503` + `Connection: close`), aborts active `GET`/`POST` streams, stops all `@metorial-outpost/*` timers, and closes the `undici` `Agent` before `closeServer(internalServer)`. Pod: `sofa-agent` handles `SIGTERM`/`SIGINT`, aborts `followCommands()`, and closes `mcpProxy` + `agent` cleanly within K8s's 30 s grace period. |
| Corrupt `~/.pi/agent/mcp.json`, missing `.pi/agent` dir, or stale `/tmp/sofa-mcp.url` | `updateJson()` ensures `mkdirSync`; `wireMcpConfig()` catches/logs corrupt JSON without throwing and is a no-op for `null` when absent; `bin/boot.ts` removes stale `/tmp/sofa-mcp.url` before spawning `sofa-agent`. |
| Private tool audit logs | One structured log line `{ workspaceId, projectId, kind, tool, listedName, durationMs, ok: !result.isError }`—never arguments, results, prompts, messages, or tokens. |

## Key Decisions & Assumed Defaults

**Decisions:**

- **Cluster-level `Secret/sofa-metorial` in namespace `sofa` (only on `sofa-api`), supporting BOTH per-endpoint Magic MCP tokens (`METORIAL_MCP_TOKENS`) and an optional default (`METORIAL_MCP_TOKEN`), NEVER in `project.secretName`:** Metorial's Magic MCP docs (`metorial-magic-mcp/references/resources.md`) confirm that a Magic MCP token (`metorial_mmcp_...`) binds to at most one endpoint (and enables consumer-scoped `INF-71` skills), whereas an instance API key (`metorial_sk_...`) works across endpoints without consumer-scoped skills. Meanwhile, `project.secretName` is mounted via `envFrom` inside untrusted workspace pods, and `sofa-api` intentionally has no RBAC to read `Secrets`. Storing `METORIAL_OUTPOST_CREDENTIAL`, `METORIAL_MCP_TOKENS` (slug -> token map), and optional `METORIAL_MCP_TOKEN` in `Secret/sofa-metorial` (namespace `sofa`, mounted only on `sofa-api`) supports multi-endpoint Magic MCP tokens for `INF-71` skills as well as single-endpoint or instance-key setups, keeps all Metorial secrets off workspace pods, and requires zero new K8s RBAC. `docs/spec.md:246` and `docs/specs/2026-12-25-inf-72-project-desk.md` will be updated in this change to match.
- **In-process Hono 4 Outpost on Node 26 rather than `McpProxy.create()`:** `@metorial-outpost/instance@0.1.1` calls `Bun.serve()`, while the nine `@metorial-outpost/*@0.1.1` packages beneath it ship compiled ESM for pure Node 26. Isolating their Hono 4 app strictly behind `outpostApp.fetch(Request)` keeps `apps/api` on pure Node 26 + Hono 5, avoids an extra loopback hop, and keeps a single-file seam (`outpost.ts`).
- **`node:http` loopback proxy (`127.0.0.1:0`) in `sofa-agent`:** Keeps `SOFA_WORKSPACE_TOKEN` strictly in `sofa-agent` memory (never on PVC or in Pi env/headers), avoids port collisions and preview-proxy exposure, avoids undici's 5-minute `bodyTimeout` and `GET` `body`/`duplex` pitfalls, and serves interactive Pi TUI, subagents, `pi mcp list`, and `pi --print` (`job`/`triage`) uniformly.
- **Strict fail-closed private tool matching (no `tool.title` fallback):** Matching strictly on `${normalizedProviderSlug}_${def.name}` or unambiguous `def.name` eliminates spoofing/collision risk across providers, and failing closed when cold-cache `tools/list` cannot be verified guarantees private tool arguments never leak to Metorial Cloud.

**Assumed defaults:**

- **Listed-tool cache TTL:** `60_000 ms` per `${workspaceId}:${endpointUrl}`, max `500` entries, max `10` `tools/list` pages on cold-cache refresh.
- **Session ownership map cap:** `2_000` active `mcp-session-id` entries (oldest evicted; deleted on `DELETE` and `revokeWorkspace()`).
- **Private tool timeout:** `30_000 ms` around `def.execute()` in `private-tools.ts` (above `INF-79`'s 25 s tool deadline), and `10_000 ms` for a cold-cache `tools/list`. The adapter's own `middlewareTimeoutMs` is `0`, which turns it off: it wraps the whole exchange, so it would also cut off external tools that take longer.
- **Time for Metorial to begin an answer:** `headersTimeout: 120_000`, as a plain JSON answer only begins once the tool is done, and Pi waits 60 s for one by default.
- **MCP server name in Pi:** `sofa` (Pi names tools `mcp__sofa__<tool>`), with Pi's default `codemode` exposure.

## Acceptance Criteria (Test Gate)

**Automated checks & Vitest + Postgres 18 tests (`nat-e/sofa`, `pnpm check`, `pnpm test`, `pnpm build`):**
- [ ] **Startup validation & endpoint selection (`outpost.test.ts`, `internal-app.test.ts`):**
  - `createOutpost()` returns `null` when all three Metorial env vars are unset; throws redacted errors (never echoing values) on partial config, invalid `METORIAL_MCP_TOKENS` JSON/types/empty strings, whitespace/control chars in credentials or tokens, or non-loopback `http:` `SOFA_METORIAL_UPSTREAM_URL`.
  - `selectToolsUrl()` selects `readToolsUrl` for `triage`, `writeToolsUrl ?? readToolsUrl` for `task`/`job`, and `deskToolsUrl ?? writeToolsUrl ?? readToolsUrl` for `desk` across every null/non-null combination.
  - Per-endpoint slug lookup in `METORIAL_MCP_TOKENS` overrides `METORIAL_MCP_TOKEN`; missing slug with no default returns `503 METORIAL_NOT_CONFIGURED` without calling upstream.
- [ ] **Auth, route isolation, SSRF, & session ownership (`internal-app.test.ts`, `outpost.test.ts`):**
  - `/internal/mcp` returns `404` on `:8080` (public) and `:8081` (private), and rejects unsupported methods (e.g. `PUT`).
  - `/internal/mcp` rejects missing, unknown, `prepare`, `sleeping`, `asleep`, `failed`, and `archived` tokens with `401`.
  - Returns `503 METORIAL_NOT_CONFIGURED` when Outpost is disabled, `503 TOOLS_UNAVAILABLE` while registration is pending or closing (`Connection: close`), `404 TOOLS_NOT_CONFIGURED` when the workspace's kind has no tools URL, and `422 INVALID_TOOLS_URL` for raw-string violations (`\`, `%2e`, `%2f`, `%5c`, `..`, whitespace/control chars, credentials, fragments), disallowed origins, or disallowed paths.
  - Cross-workspace and cross-endpoint `mcp-session-id` requests are rejected with `403 FORBIDDEN` without hitting upstream.
- [ ] **Header isolation, streaming `GET` + `POST` SSE, `readOnlyRootFilesystem`, & `SIGTERM` (`outpost.test.ts`, `main.test.ts`):**
  - Fake Metorial receives the resolved endpoint bearer token + Outpost signature headers, and **never** receives `SOFA_WORKSPACE_TOKEN` or any `x-sofa-*` header; outbound `fetch` refuses redirects (`redirect: 'error'`) and blocks any `Authorization` header whose `hashToken()` matches an active workspace `tokenHash`.
  - Outpost starts cleanly against a local fake Metorial server with `HOME=/nonexistent` / read-only filesystem (zero disk writes).
  - Both `GET /internal/mcp` and streaming `POST /internal/mcp` (`text/event-stream`) stream SSE frames incrementally without buffering; `outpost.revokeWorkspace(id)` and `outpost.close()` terminate active `GET` and `POST` streams immediately.
  - Sending `SIGTERM` to `main.ts` with Outpost enabled exits cleanly with zero leaked timers or hanging connections.
- [ ] **Private tool registry & middleware (`private-tools.test.ts`):**
  - Matches `${normalizedProviderSlug}_${def.name}` and unambiguous exact `def.name`; does **not** match via slugless `tool.title`.
  - Answers listed private tools locally (across separate HTTP `POST` requests via `${workspaceId}:${endpointUrl}` cache) with zero `tools/call` traffic sent to fake Metorial, defaults omitted `arguments` to `{}`, rejects non-object `arguments`, strips `operationInfo`, re-checks `ctx.signal.aborted` before `def.execute()`, supports text + image `CallToolResult`, and logs one redacted audit line with `ok: !result.isError`.
  - Cold-cache `tools/list` isolates pagination in a local `Map`, caches empty maps for 60 s, and **fails closed** on 5xx, timeout, or > 10 pages (`isError: true`, `"Unable to verify tool permissions"`) without forwarding candidate private tool args to fake Metorial.
  - Confirmed unlisted/filtered-out tool names and non-private tools (`github_*`) forward to fake Metorial without extra `tools/list` calls.
- [ ] **Pod manifests, `node:http` proxy, dotfiles, `Job`, & pod shutdown (`workspace-manifests.test.ts`, `mcp-proxy.test.ts`, `dotfiles.test.ts`, `boot.test.ts`, `job.test.ts`, `sync.test.ts`, `commands.test.ts`):**
  - `buildPod()` sets `SOFA_MCP_ENABLED=1` only when `outpostEnabled && selectToolsUrl(...) !== null`, and never puts Metorial URLs or tokens in pod env.
  - `sofa-agent` `node:http` loopback proxy binds `127.0.0.1:0`, injects `Bearer <workspaceToken>`, strips incoming `Authorization`, rejects non-`/mcp` paths and unsupported methods, handles `GET`/`POST`/`DELETE`, and streams SSE frames incrementally.
  - `bootDotfiles()`, `Job` (`job.test.ts` via `writeWorkspace()`), and `syncDotfiles()` write `mcpServers.sofa` (without tokens) when `mcpUrl` is set, preserve it across `sofa sync`, make `wireMcpConfig(home, null)` a no-op when `mcp.json` is absent or has no `sofa` entry, remove stale `sofa` entries when present, create `.pi/agent` if missing, and log-and-continue on corrupt `mcp.json`.
  - `bin/boot.ts` removes stale `/tmp/sofa-mcp.url` before spawning `sofa-agent`; `followCommands()` honors `AbortSignal` and `sofa-agent` exits cleanly on `SIGTERM`.
- [ ] **Docs & Dockerfile smoke test:** `docs/spec.md:246` and `docs/specs/2026-12-25-inf-72-project-desk.md` updated to record `Secret/sofa-metorial`; `apps/api/Dockerfile` builds and passes `scripts/smoke-test.sh` cleanly on pure Node 26 without Metorial env vars configured.

**Live end-to-end verification on `klabs-kflix-2770800`:**
- [ ] `SopsSecret/sofa-metorial` deploys cleanly in namespace `sofa`; `sofa-api` logs Outpost registration against `kotor-labs-966` and stays Ready.
- [ ] Starting a workspace on a project with `writeToolsUrl` configures `~/.pi/agent/mcp.json` with `sofa -> http://127.0.0.1:<port>/mcp` (zero tokens on disk or in `env`), and `pi mcp list` inside the pod connects and lists the project's Metorial tools (including resources).
- [ ] Running an interactive Pi tool call executes against Metorial Cloud; `sofa sync` keeps `mcpServers.sofa` intact; putting the workspace to sleep immediately invalidates its token (`401` on `/internal/mcp`).
- [ ] A project with no tools URLs boots cleanly with no `sofa` entry in `mcp.json`.

**High-risk areas (human diff check required):** per-slug token resolution, `AsyncLocalStorage` context propagation, `hashToken` outbound guard, `mcp-session-id` ownership enforcement, raw-string SSRF validation + `redirect: 'error'` in `apps/api/src/outpost.ts`, fail-closed private-tool interception in `apps/api/src/private-tools.ts`, audit log redaction, and `klabs` `SopsSecret/sofa-metorial` wiring (never mounted on workspace pods).
