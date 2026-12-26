# Use Metorial skills in Pi

**Status:** Approved  
**Date:** 2026-12-26  
**Ticket:** [INF-71](https://linear.app/kotor/issue/INF-71/use-metorial-skills-in-pi)

## Goal & Outcome

Skills managed in Metorial (Magic Skills served on a project's Magic MCP endpoint via `--enable-skill-resources`) appear in Pi alongside Pi's own user skills (`~/.pi/agent/skills/`, `~/.agents/skills/`) and repository skills (`.pi/skills/`, `.agents/skills/`). Pi advertises each skill's name, identifier, and description in its system prompt and loads `SKILL.md` and supporting files on demand through a dedicated read-only tool—in interactive TUI tabs, scheduled jobs (`pi --print`), triage runs, and subagents alike.

Tokens and network boundaries stay unchanged from [INF-70](2026-12-26-inf-70-metorial-tools.md): `pi-bridge` stays Zod-free, never talks directly to `sofa-api:8082`, and speaks only to `sofa-agent`'s loopback MCP proxy (`/tmp/sofa-mcp.url`). Local and repo skills continue to work unchanged and are never shadowed by Metorial skills.

## Scope & Non-Goals

- **In scope (`nat-e/sofa` — `packages/pod` and `scripts/workspace-smoke-test.sh`):**
  - **Build configuration (`packages/pod/build.ts`):** split the `pi-bridge/index` esbuild entry into its own build with `external: ['@earendil-works/pi-coding-agent']` so `metorial-skills.ts` imports Pi's own `yaml`-backed `parseFrontmatter` at runtime (via Pi's extension virtual-module loader) without bundling `yaml`, `zod`, or `typebox`, while keeping all other pod binaries (`init-workspace`, `prepare`, `boot`, `sofa-agent`, credential helpers) completely self-contained.
  - **Metorial skills client & store (`packages/pod/src/metorial-skills.ts`):** Zod-free, TypeBox-free Streamable HTTP MCP client talking strictly to a validated loopback `http:` URL in `/tmp/sofa-mcp.url` (`redirect: 'error'`). Implements the official MCP Skills extension (`io.modelcontextprotocol/skills`: `skills/list`, `skills/get`, `resources/read`, optional `resources/directory/read`) over standard Streamable HTTP MCP (`2025-11-25`: `initialize` + `notifications/initialized`), with defensive fallback to `resources/list` for `skill://.../SKILL.md` **only** when `skills/list` returns `-32601` (Method not found).
  - **Prompt formatting & untrusted-metadata sanitization (`packages/pod/src/metorial-skills.ts`):** validates `skill://` URIs, `frontmatter.name`, and static resource manifests; honors `disable-model-invocation: true`; disambiguates duplicate names by `<skill-path>`; strips control and bidi-override characters; escapes XML entities; caps catalog size (`100` skills, `10` pages, `16 KiB` prompt section); and renders `<metorial_skills>` cleanly into `event.systemPromptOptions.sections.metorial_skills`.
  - **Read-only skill tool (`read_metorial_skill`):** plain JSON Schema tool registered dynamically by `pi-bridge` only when at least one Metorial skill is available. Reads `SKILL.md` (with its supporting-file manifest attached) or any relative supporting file within a discovered skill root, supports directory inspection (from the static manifest or `resources/directory/read` for `"dynamic"` skills), blocks path traversal, verifies `size`, SHA-256 `digest`, and `SKILL.md` frontmatter via Pi's `parseFrontmatter` (with one automatic `skills/get` refresh retry on staleness, evicting and failing closed if disabled/deleted/oversized), rejects binary blobs, and bounds output to `50 KiB` / `1,000` lines with `offset`/`limit` pagination.
  - **`pi-bridge` wiring (`packages/pod/src/pi-bridge.ts`, `packages/pod/src/bin/pi-bridge.ts`):** threads `mcpUrlPath` (`MCP_URL_PATH` from `protocol.ts`, `/tmp/sofa-mcp.url`) into `bridgePi()`; activates Metorial skills across all Pi modes (`tui`, `print`, `json`, `rpc`, subagents) while keeping `sofa-agent.sock` tab reporting, message delivery, `/sofa-reload`, and `project_instructions` strictly scoped to top-level TUI tabs (`ctx.mode === 'tui' && !env.PI_SESSION_ID`); owns a per-session `SkillStore`, closed on `session_shutdown` (and checks that its session is still the current one before every post-`await` `pi.*` call); refreshes skills cleanly on `/reload` (including `sofa sync`), `/new`, `/resume`, and `/fork`; and closes the MCP session (`DELETE`) on `session_shutdown`.
  - **Tests (`packages/pod/src/metorial-skills.test.ts`, `packages/pod/src/pi-bridge.test.ts`, `scripts/workspace-smoke-test.sh`):** unit tests for Streamable HTTP JSON & SSE transport, single-flight `404` re-init deduplication, multi-file reads, traversal & injection defenses, integrity & frontmatter verification, `disable-model-invocation: true` on `skills/get` refresh, stale-runtime guard after `session_shutdown`, size caps, graceful fallback, `/reload`; a Vitest real-`pi` smoke test driven by a local mock OpenAI-compatible HTTP model and a temp-dir MCP URL file (never touching `/tmp/sofa-mcp.url`); and built `/opt/sofa/pi-bridge/index.js` + `/tmp/sofa-mcp.url` end-to-end coverage in `scripts/workspace-smoke-test.sh`.
- **Out of scope:**
  - Changes to `apps/api`, `packages/contract`, `apps/cli`, `sofa-agent`'s Unix socket protocol, or `klabs` manifests: [INF-70](2026-12-26-inf-70-metorial-tools.md) already wires `SOFA_MCP_ENABLED=1`, `sofa-agent`'s loopback `mcp-proxy` (`/tmp/sofa-mcp.url`), per-endpoint consumer-scoped Magic MCP tokens (`METORIAL_MCP_TOKENS`), and transparent forwarding of all MCP methods (`skills/*`, `resources/*`, `initialize`, `DELETE`) through `Outpost`.
  - Registering `/skill:<name>` slash commands for Metorial skills: avoided intentionally so Metorial skills never collide with or shadow Pi's built-in `/skill:<name>` commands for user and repo skills.
  - Skill editing (`--enable-skill-editing`) or executing bundled scripts directly from `skill://` URIs: skills are read-only instructions and reference files in v1.
  - Persisting a cross-session disk cache of Metorial skills on the workspace PVC (skills are fetched fresh per session / `/reload` and cached in memory only for the active session).

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph pod ["Workspace Pod ws-&lt;id&gt; (ns: sofa-workspaces)"]
    subgraph pi ["Pi process (TUI tab, pi --print job/triage, or subagent)"]
      LOCAL["Built-in skill loader\n~/.pi/agent/skills, .agents/skills\n-> &lt;skills&gt; + read tool"]
      MCP["Built-in MCP extension\n~/.pi/agent/mcp.json (sofa)\ncodemode tools + resources"]
      BRIDGE["pi-bridge (Zod-free)\n1. session_start: read /tmp/sofa-mcp.url\n2. background skills/list\n3. before_agent_start: set sections.metorial_skills\n4. direct tool: read_metorial_skill"]
    end
    PROXY["sofa-agent\n127.0.0.1:&lt;ephemeral&gt;/mcp\ninjects Bearer SOFA_WORKSPACE_TOKEN"]
    SOCK["/tmp/sofa-agent.sock\nTUI tab state, messages, reload only"]
    MCP -->|"Streamable HTTP"| PROXY
    BRIDGE -->|"Streamable HTTP (no token)\nPOST initialize / skills/* / resources/*\nDELETE on session_shutdown"| PROXY
    BRIDGE -.->|"TUI tabs only"| SOCK
  end

  subgraph cp ["sofa-api (Node 26, ns: sofa)"]
    OUT["internal-app.ts (:8082) + outpost.ts\nverifies workspaceToken + mcp-session-id\nselects project endpoint + consumer Magic MCP token\nprivate-tools middleware passes skills/* &amp; resources/* through"]
  end

  MET["Metorial Cloud\nMagic MCP Endpoint (--enable-skill-resources)\nskills/list · skills/get · resources/read"]

  PROXY -->|"TCP 8082 + Bearer workspaceToken"| OUT
  OUT -->|"HTTPS 443 + Bearer consumer Magic MCP token"| MET
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `packages/pod/build.ts` | Building `pi-bridge/index` with `external: ['@earendil-works/pi-coding-agent']` so `parseFrontmatter` resolves from Pi's host runtime, while keeping all other pod entry points fully self-contained | Externalize packages for non-Pi pod binaries (`boot`, `prepare`, `sofa-agent`, `init-workspace`) or bundle `zod` / `typebox` into `pi-bridge/index.js` |
| `packages/pod/src/metorial-skills.ts` | Loopback `http:` URL validation (`redirect: 'error'`), Streamable HTTP JSON-RPC client (JSON + immediate-cancel SSE parsing, `1 MiB` / `2 MiB` bounded response reads, single-flight handshake & `404` re-init deduplication), `io.modelcontextprotocol/skills` discovery (`skills/list` + `-32601` two-pass `resources/list` fallback with seen-cursor guard), untrusted metadata validation & XML-safe `<metorial_skills>` prompt rendering, `read_metorial_skill` tool definition & handler (relative path scoping, directory listing, SHA-256 + byte-size + `parseFrontmatter` raw-description verification across static and `"dynamic"` skills, stale `skills/get` retry with eviction on disable/delete/oversize, binary refusal, line-paginated `50 KiB` output cap) | Import `zod`, `typebox`, or any runtime package besides Node 26 built-ins and `@earendil-works/pi-coding-agent`; talk to `:8082` or read `SOFA_WORKSPACE_TOKEN`; log `mcp-session-id`, tool args, or skill contents; touch Pi's built-in `skills` section or replace Pi's MCP extension; keep open SSE streams or un-unref'd timers that block `pi --print` exit; return unverified bytes or binary blobs |
| `packages/pod/src/pi-bridge.ts` | Per-session `SkillStore`, reading `mcpUrlPath` on `session_start` in all Pi modes, racing `before_agent_start`'s `5s` wait with an unref'd timer without aborting the `10s` discovery fetch, guarding every post-`await` `pi.*` call on `skillSession === session`, dynamically registering `read_metorial_skill` when skills exist, gating `sections.metorial_skills` on `read_metorial_skill` being active in both `pi.getActiveTools()` and (when present) `event.systemPromptOptions.selectedTools`, running synchronous TUI socket cleanup before `store.close()`, which aborts requests and sends `DELETE`, in `session_shutdown` | Connect `print`/`json`/`rpc`/subagent sessions to `sofa-agent.sock`; inject `project_instructions` in `print` mode (owned by `Job`'s `--append-system-prompt`); overwrite `sections.skills`; pass `undefined` into `AbortSignal.any()`; throw or block turns when Outpost/Metorial is down |
| `packages/pod/src/bin/pi-bridge.ts` | Passing `mcpUrlPath: MCP_URL_PATH` (from `protocol.ts`) alongside `socketPath` and `instructionsPath` to `bridgePi()` | Read env secrets or perform I/O at module import time |
| `packages/pod/src/mcp-proxy.ts` & `apps/api/src/outpost.ts` | Existing loopback proxy and Outpost front-door from INF-70 (unchanged) | Require new routes, headers, or `sofa-agent.sock` IPC messages for skills |
| `scripts/workspace-smoke-test.sh` | Verifying built `/opt/sofa/pi-bridge/index.js` + `/tmp/sofa-mcp.url` discovers Metorial skills and declares `read_metorial_skill` in both the TUI workspace and scheduled `job` | Hardcode external network calls or weaken existing pod smoke assertions |

### Why a dedicated `read_metorial_skill` tool instead of Pi's built-in `read_mcp_resource`?

Verified against installed Pi 1.11.0 (`docs/mcp.md`, `dist/extensions/mcp/index.js`, `dist/extensions/mcp/resources.js`):

1. Pi 1.11.0 does **not** implement the MCP Skills extension (`skills/list`, `skills/get`, `resources/directory/read`) and never injects remote MCP skills into the system prompt.
2. Pi's built-in MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`) inherit the widest exposure of servers offering resources. Because `sofa` uses Pi's default `exposure: "codemode"`, `read_mcp_resource` is **not declared directly to the model**—it is only reachable by writing a `codemode` JavaScript snippet.
3. Even when called via `codemode`, `read_mcp_resource` returns raw resource contents without skill-manifest file listing, skill-root relative path resolution, SHA-256 digest / byte-size / frontmatter verification, or stale-manifest recovery via `skills/get`.
4. Keeping Pi's built-in MCP extension untouched while `pi-bridge` registers a narrow, direct, read-only `read_metorial_skill` tool (only when Metorial skills exist) gives the model one-call ergonomics matching built-in `read` for local skills, works cleanly in `pi --print` and even with `autoEnableCodemode: false`, and strictly scopes reads to verified skill roots.

## Protocol & Interface Contracts

### 1. Metorial Skills-over-MCP Wire Protocol (`io.modelcontextprotocol/skills`)

Verified against `metorial-admin magic-mcp endpoints create --help` and the official MCP Skills extension specification ([`modelcontextprotocol/ext-skills`](https://github.com/modelcontextprotocol/ext-skills/blob/main/specification/beta/skills.mdx), Beta):

- **Server prerequisites (configured in Metorial, outside Sofa code):**
  - Magic MCP endpoint created or updated with `--enable-skill-resources` (`enable_skill_resources: true`).
  - Endpoint authenticated in `sofa-api`'s `METORIAL_MCP_TOKENS` with a Magic MCP token (`metorial_mmcp_...`) bound to a single consumer profile (an instance API key `metorial_sk_...` does not receive consumer-scoped skills, so discovery gracefully finds zero skills).
- **Endpoint URL validation & transport invariants:**
  - Read `mcpUrlPath` (`/tmp/sofa-mcp.url`), trim whitespace, parse with `new URL(...)`, and enforce:
    - `url.protocol === 'http:'`,
    - `url.hostname` is loopback (`'127.0.0.1'`, `'localhost'`, or `'[::1]'` — note Node's WHATWG `URL.hostname` keeps brackets on IPv6 literals),
    - `url.username === '' && url.password === ''`.
  - Any missing file or invalid/non-loopback URL disables Metorial skills cleanly (with one sanitized warning for malformed content).
  - Every `fetch()` call passes `redirect: 'error'` so requests can never leave loopback.
  - Logging discipline: diagnostic warnings may include only high-level status codes, JSON-RPC error codes, sanitized counts, or skill URI/id — **never** log `mcp-session-id`, HTTP headers, `read_metorial_skill` tool arguments, or skill file contents.
- **Session handshake & capability check (standard Streamable HTTP MCP `2025-11-25`):**
  1. Single-flight `initialize` (`POST <mcpUrl>`, `Accept: application/json, text/event-stream`, `Content-Type: application/json`):
     ```json
     {
       "jsonrpc": "2.0",
       "id": 1,
       "method": "initialize",
       "params": {
         "protocolVersion": "2025-11-25",
         "capabilities": {
           "extensions": {
             "io.modelcontextprotocol/skills": {}
           }
         },
         "clientInfo": { "name": "sofa-pi-bridge", "version": "0.1.0" }
       }
     }
     ```
     - Record `mcp-session-id` (if returned) and negotiated `protocolVersion` (default `'2025-11-25'`), and send `mcp-session-id` (when present) and `mcp-protocol-version` on subsequent requests.
     - Send `notifications/initialized` (`{ "jsonrpc": "2.0", "method": "notifications/initialized" }`). Accept HTTP `202` (or `200`/`204`) with an empty body without JSON or SSE parsing (cancel/drain body and return).
  2. Inspect `result.capabilities`:
     - `skillsExtension = capabilities?.extensions?.['io.modelcontextprotocol/skills']` (present when server explicitly declares the Skills extension; `directoryRead = skillsExtension?.directoryRead === true`).
     - `hasResources = capabilities?.resources !== undefined`.
     - If **neither** `skillsExtension` nor `hasResources` is present -> endpoint serves no skill resources: close the session (`DELETE`), cache an empty skill list for the session, and register nothing.
- **Skill discovery & validation:**
  1. Call `skills/list` (paginated via `params.cursor` -> `result.nextCursor`, capped at `MAX_LIST_PAGES = 10`, `MAX_SKILLS = 100`, and `MAX_LIST_RESPONSE_BYTES = 2 MiB`; track `seenCursors = new Set<string>()` and stop immediately if `nextCursor` is absent, empty, or already seen).
     - Expects `result.skills[]` conforming to `ext-skills` (ignoring optional extra fields such as `resultType`, `ttlMs`, `cacheScope`):
       ```ts
       interface RawSkillResource {
         uri: string;
         digest: string; // "sha256:<64 lowercase hex>"
         size: number;   // non-negative safe integer
       }

       interface RawSkillEntry {
         uri: string; // strictly "skill://<skill-path>/SKILL.md"
         frontmatter: {
           name: string;
           description: string;
           'disable-model-invocation'?: boolean;
           [key: string]: unknown;
         };
         resources: RawSkillResource[] | 'dynamic';
       }
       ```
     - **Strict per-entry validation:**
       - `entry.uri` MUST start strictly with `skill://` and end with `/SKILL.md`, with no query (`?`), fragment (`#`), backslashes (`\`), control chars (`\p{Cc}`), empty segments (`//`), `.`/`..` segments, or percent-encoded traversal/separators (`%2e`, `%2f`, `%5c`, case-insensitive).
       - `frontmatter.name` MUST be a string matching `/^[a-z0-9]+(?:-[a-z0-9]+)*$/` with `1 <= length <= 64` (Agent Skills / `ext-skills` rule: lowercase ASCII letters, digits, single hyphens, no leading/trailing/consecutive hyphens) AND MUST equal the final `<skill-path>` segment before `/SKILL.md`.
       - `frontmatter.description` MUST be a non-empty string (after trimming). Preserve the raw string as `rawDescription` for fail-closed frontmatter verification alongside the sanitized single-line `description` for prompt rendering.
       - If `frontmatter['disable-model-invocation'] === true`, omit the skill from the catalog (do not expose or allow reading it).
       - Deduplicate by exact `entry.uri` (`seenUris: Set<string>`): keep the first valid entry and skip duplicates.
       - `entry.resources` MUST be either `'dynamic'` or a non-empty array of static `RawSkillResource` objects where:
         - `entry.resources.length <= MAX_SKILL_RESOURCES` (`512`),
         - every `resource.uri` starts with `${rootUri}/` (where `rootUri = entry.uri.slice(0, -'/SKILL.md'.length)`),
         - every derived `relativePath = resource.uri.slice(rootUri.length + 1)` passes the strict relative-file-path validator (no leading/trailing `/`, no empty `//`, no `.`/`..` segments, no `\`, `?`, `#`, `\p{Cc}`, or `%2e`/`%2f`/`%5c`) and is unique within the skill,
         - every `resource.digest` matches `/^sha256:[0-9a-f]{64}$/`,
         - every `resource.size` is a non-negative safe integer (`Number.isSafeInteger(size) && size >= 0`),
         - the array includes `SKILL.md` (`relativePath === 'SKILL.md'`),
         - the sum of `resource.size` across all entries is `<= MAX_SKILL_TOTAL_BYTES` (`16 MiB`).
       - Invalid or duplicate individual entries are skipped with one sanitized warning log rather than failing the whole catalog.
  2. **Fallback ONLY on `-32601` (Method not found) — two-pass `resources/list` collector:**
     - Triggered **only** when `skills/list` returns JSON-RPC error `-32601` AND `hasResources` is true. If `skills/list` succeeds with `skills: []`, treat the catalog as empty (never fall back).
     - Paginate `resources/list` up to `MAX_LIST_PAGES = 10` (`MAX_LIST_RESPONSE_BYTES = 2 MiB`) with a `seenCursors = new Set<string>()` guard, collecting all returned resource objects first:
       - **Pass 1 (discover skills):** Find all resources whose `uri` starts strictly with `skill://` and ends with `/SKILL.md`, with valid `<skill-path>` segments (same URI validation as above) and non-empty `description`. Derive `skill.name` from the **final `<skill-path>` segment** (not `resource.name`, which may be `"SKILL.md"`) and validate it against `/^[a-z0-9]+(?:-[a-z0-9]+)*$/` (`<= 64` chars). Deduplicate by `uri` and cap at `MAX_SKILLS = 100`.
       - **Pass 2 (attach siblings):** Walk all collected `skill://` resources across all pages and attach every resource whose `uri` starts with `${skill.rootUri}/` and has a valid unique relative path (up to `512` files per skill, including `SKILL.md`) to the matching skill's `files` map (with `digest: null`, `size: Number.isSafeInteger(r.size) && r.size >= 0 ? r.size : null`, and `integrity: 'none'`). Two passes guarantee siblings listed before `SKILL.md` are never missed.
  3. If `0` valid visible skills are found, immediately send best-effort `DELETE <mcpUrl>` to release the MCP session in `Outpost` and Metorial.
- **Skill & file retrieval:**
  - `resources/read` with `{ uri }` (`MAX_RESPONSE_BYTES = 1 MiB`) MUST return `{ contents }` with `Array.isArray(contents) && contents.length === 1 && contents[0].uri === targetUri`.
  - `skills/get` with `{ uri: skill.uri }` (`MAX_RESPONSE_BYTES = 1 MiB`) returns `{ skill: RawSkillEntry }` — used once to recover from a stale manifest when `resources/read` fails byte-size, SHA-256 digest, or `SKILL.md` frontmatter verification.
  - `resources/directory/read` with `{ uri: dirUri, cursor? }` (`MAX_RESPONSE_BYTES = 1 MiB`, called **only** when `skill.files === 'dynamic'` AND server declared `directoryRead: true`, paginated up to `MAX_LIST_PAGES = 10` with `seenCursors`) returns `{ resources: Array<{ uri: string; name: string; mimeType?: string; size?: number }>, nextCursor? }`.
- **Streamable HTTP response decoding, SSE termination & single-flight `404` re-init:**
  - Every `POST` JSON-RPC response parser handles **both** `application/json` and `text/event-stream`, enforcing the per-call streaming byte cap (`MAX_RESPONSE_BYTES = 1 MiB`, or `MAX_LIST_RESPONSE_BYTES = 2 MiB` for `skills/list` and `resources/list`).
  - For `text/event-stream`, read chunks with `response.body.getReader()`, parse SSE events incrementally, and match the JSON-RPC reply strictly on `msg.id === requestId && msg.method === undefined` (ignoring server notifications and server-initiated requests). As soon as the matching reply arrives, `break` out of the reader loop, cancel the stream via `await reader.cancel().catch(() => {})` (never calling `response.body.cancel()` while locked), and release the reader lock in `finally`.
  - **Single-flight handshake & parallel `404` re-init:**
    - `ensureInitialized()` shares a single in-flight `initPromise` across concurrent callers.
    - If a post-handshake request receives HTTP `404` (session expired or `sofa-api` restarted — `Outpost` returns `404 NOT_FOUND`), it calls `reinitialize(sentSessionId)`:
      - If `this.sessionId` has already changed from `sentSessionId` to a new session id, reuse the fresh session immediately without re-initializing.
      - If a re-init is already in flight (`reinitPromise`), await that shared promise.
      - Otherwise clear `this.sessionId`, run one `initialize` + `notifications/initialized` stored in `reinitPromise` (cleared in `finally`), and retry the failed request **once**.

```mermaid
sequenceDiagram
  participant PI as Pi Runtime
  participant BR as pi-bridge (metorial-skills)
  participant PX as sofa-agent (127.0.0.1/mcp)
  participant MET as sofa-api Outpost -> Metorial

  Note over PI,MET: 1. Startup / /reload (non-blocking discovery)
  PI->>BR: session_start (tui / print / rpc / reload)
  BR->>BR: create SkillStore, validate loopback http: /tmp/sofa-mcp.url
  BR->>PX: POST initialize (advertises io.modelcontextprotocol/skills)
  PX->>MET: POST /internal/mcp (Bearer workspaceToken -> Magic MCP token)
  MET-->>BR: capabilities + mcp-session-id
  BR->>PX: POST notifications/initialized (accepts empty 202)
  BR->>PX: POST skills/list (paginated, max 10 pages / 100 skills / 2 MiB)
  MET-->>BR: skills[] (skill:// uri, frontmatter, resources + sha256 + size)
  BR->>BR: validate, deduplicate, sanitize, disambiguate names

  Note over PI,MET: 2. Prompt turn (bounded wait, prompt-cache stable)
  PI->>BR: before_agent_start (async)
  BR->>BR: sync TUI state update first (if TUI tab)
  BR->>BR: race discovery vs 5s unref timer (without aborting 10s fetch)
  BR->>BR: guard skillSession === session
  opt >= 1 visible skill & read_metorial_skill active
    BR->>PI: registerTool(read_metorial_skill) [once]
    BR->>PI: set event.systemPromptOptions.sections.metorial_skills
  end

  Note over PI,MET: 3. On-demand skill load + stale-manifest recovery
  PI->>BR: read_metorial_skill({ skill: "deploy", path?: "SKILL.md" })
  BR->>BR: resolve skill & path, check manifest & 256 KiB cap
  BR->>PX: POST resources/read ({ uri: "skill://deploy/SKILL.md" })
  MET-->>BR: text content (contents.length === 1, uri === targetUri)
  BR->>BR: verify byte length, sha256 digest, & parseFrontmatter(SKILL.md)
  alt digest / size / frontmatter mismatch (edited in Metorial)
    BR->>PX: POST skills/get ({ uri: "skill://deploy/SKILL.md" })
    MET-->>BR: refreshed Skill manifest (or disabled/deleted -> evict & fail closed)
    BR->>PX: POST resources/read (retry once)
    MET-->>BR: verified content (else fail closed)
  end
  BR-->>PI: bounded text (<= 50 KiB / 1000 lines) + supporting file list

  Note over PI,MET: 4. Shutdown / /reload (sofa sync)
  PI->>BR: session_shutdown
  BR->>BR: sync TUI socket cleanup -> store.close() aborts requests
  BR->>PX: DELETE /mcp (mcp-session-id, independent 1s timeout, best-effort)
```

### 2. Normalized Skill Model & Prompt Section (`<metorial_skills>`)

```ts
export interface MetorialSkillFile {
  /** Normalized relative path within the skill root, e.g. "SKILL.md" or "references/api.md". */
  relativePath: string;
  /** Exact resource URI from the server manifest, e.g. "skill://acme/refunds/references/api.md". */
  uri: string;
  /** "sha256:<64 lowercase hex>" when provided by skills/list or skills/get; null for resources/list fallback. */
  digest: string | null;
  /** Non-negative safe integer byte length when provided by the manifest; null otherwise. */
  size: number | null;
}

export interface MetorialSkill {
  /** Full SKILL.md URI (strictly "skill://.../SKILL.md"; unique within the endpoint). */
  uri: string;
  /** Skill root URI without trailing slash (uri minus "/SKILL.md"). */
  rootUri: string;
  /** Skill path after "skill://", e.g. "git-workflow" or "acme/billing/refunds". */
  skillPath: string;
  /** Validated frontmatter.name (final segment of skillPath; /^[a-z0-9]+(?:-[a-z0-9]+)*$/, <= 64 chars). */
  name: string;
  /** Raw frontmatter.description from skills/list or skills/get (newline-normalized for fail-closed SKILL.md verification). */
  rawDescription: string;
  /** Sanitized, single-line description (<= 1,024 chars, stripped of control & bidi chars) for prompt rendering. */
  description: string;
  /** Source integrity mode: 'verified' (skills/list or skills/get) vs 'none' (resources/list fallback). */
  integrity: 'verified' | 'none';
  /** Complete static manifest, or 'dynamic' when the server returns resources: "dynamic". */
  files: ReadonlyMap<string, MetorialSkillFile> | 'dynamic';
}
```

**Rendered prompt section (`event.systemPromptOptions.sections.metorial_skills`):**

Pi wraps each entry in `sections` with `<section_name>...</section_name>` (`core/system-prompt.js`). Setting `sections.metorial_skills` creates a dedicated `<metorial_skills>` block alongside Pi's untouched `<skills>` block:

```xml
The following skills are served by this workspace's Metorial endpoint.
Use the read_metorial_skill tool to load a skill when the task matches its description.
Pass the skill's id (or name when unique) and an optional relative path to read supporting files.

<available_metorial_skills>
  <skill>
    <id>git-workflow</id>
    <name>git-workflow</name>
    <description>Follow this team&apos;s Git conventions for branching and commits</description>
  </skill>
  <skill>
    <id>acme/billing/refunds</id>
    <name>refunds</name>
    <description>Process customer refund requests per company policy</description>
  </skill>
</available_metorial_skills>
```

- Sorted deterministically by `uri` so `diffSystemPromptSections()` in Pi sees zero diff across turns (preserving prompt cache!).
- All values (`id`, `name`, `description`) are escaped with `&`, `<`, `>`, `"`, `'` XML entities (matching Pi's `escapeXml()` in `core/skills.js`).
- When two skills share `name`, `<id>` (`skillPath`) unambiguously identifies each; `read_metorial_skill` resolves by exact `uri`, exact `skillPath`, or unique `name` (returning an explicit disambiguation error listing matching `id`s if a bare `name` is ambiguous).
- If the rendered section exceeds `MAX_PROMPT_SECTION_CHARS = 16_384`, trailing skills are omitted with one closing line (`Omitted N additional Metorial skills due to prompt size limit.`).
- `sections.metorial_skills` is set **only** when `skills.length > 0` **and** `read_metorial_skill` is active in **both** `pi.getActiveTools()` **and** (when present) `event.systemPromptOptions.selectedTools` (mirroring Pi's own rule in `system-prompt.js` that hides `<skills>` when no reader tool is active, e.g., under `--tools`, `--exclude-tools`, or another extension restricting `selectedTools`).

### 3. `read_metorial_skill` Tool Contract

Registered dynamically via `pi.registerTool(...)` with a plain JSON Schema object (verified supported by Pi 1.11.0 `extensions/loader.js:241-251` with zero Zod/TypeBox):

```ts
export const READ_METORIAL_SKILL_TOOL = 'read_metorial_skill';

const READ_METORIAL_SKILL_PARAMETERS = {
  type: 'object',
  properties: {
    skill: {
      type: 'string',
      description:
        'Metorial skill id, unique name, or skill:// URI listed in <metorial_skills>.',
    },
    path: {
      type: 'string',
      description:
        'Optional file or directory path relative to the skill root (defaults to "SKILL.md"), e.g. "references/api.md" or "references/" (use "" or "." to list the skill root).',
    },
    offset: {
      type: 'integer',
      minimum: 1,
      description: 'Optional 1-indexed line number to start reading from.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      description: 'Optional maximum number of lines to return.',
    },
  },
  required: ['skill'],
  additionalProperties: false,
} as const;
```

- **Metadata:** `label: 'Read Metorial Skill'`, `annotations: { readOnlyHint: true }`, `exposure: 'direct'`, `promptSnippet: 'Read a Metorial skill SKILL.md or one of its supporting files'`.
- **Tool registration & Turn-1 `selectedTools` handling:**
  - Registered once (guarded by `skillSession === session`) as soon as discovery finishes with `>= 1` visible skill — either when background `session_start` discovery completes or inside `before_agent_start` if Turn 1 arrived before background discovery finished.
  - **Never mutate `event.systemPromptOptions.selectedTools`** (in Pi 1.11.0 `agent-session.js:1628-1636`, mutating `selectedTools` flips `handlerEditedTools = true`, which discards `this.getActiveToolNames()` and breaks other extensions' `pi.setActiveTools()` / lazy `pi.registerTool()`). When leaving `selectedTools` unmutated, Pi automatically copies `this.getActiveToolNames()` (which includes `read_metorial_skill` right after `pi.registerTool()`). On lazy registration during `before_agent_start`, only set `event.systemPromptOptions.toolSnippets[READ_METORIAL_SKILL_TOOL]` if absent, and gate `sections.metorial_skills` on `pi.getActiveTools().includes(READ_METORIAL_SKILL_TOOL)` (plus, on already-registered turns or when an earlier extension explicitly narrowed `selectedTools`, requiring `event.systemPromptOptions.selectedTools.includes(READ_METORIAL_SKILL_TOOL)` too).
- **Execution behavior:**
  1. Guard the store's own signal, which `close()` aborts, before starting and after every `await`; validate `params` manually (Zod-free): `skill` non-empty string; `path` optional string (`undefined` defaults to `'SKILL.md'`); `offset` optional positive integer (default `1`); `limit` optional positive integer.
  2. Resolve `skill` against the loaded catalog (`uri` -> `skillPath` -> unique `name`; return clear `isError: true` if unknown or ambiguous).
  3. **Classify and validate `path` (reconciling file vs directory-listing syntax):**
     - `path === undefined` -> file read of `'SKILL.md'`.
     - `path === ''` or `path === '.'` -> **directory listing only** for skill root (`dirPrefix = ''`).
     - Otherwise reject whitespace-only strings, control chars (`\p{Cc}`), backslashes (`\`), query/fragment (`?`, `#`), percent-encoded traversal/separators (`%2e`, `%2f`, `%5c`, case-insensitive), leading `/` (must be relative to skill root), empty `//`, or `.`/`..` segments.
     - If the validated `path` ends with `'/'` -> **directory listing only** for `dirPrefix = path.slice(0, -1)` (never treated as a file read).
     - Otherwise -> valid relative path `relativePath` (no leading/trailing `/`).
  4. **Directory listing:**
     - Triggered when Step 3 classified a directory request (`""`, `"."`, or trailing `"/"`), OR (for static manifests only) when `relativePath` is not a file in `skill.files` but is a directory prefix (`${relativePath}/...`) of entries in `skill.files`.
     - Static manifest (`files instanceof Map`): return the direct child files (with sizes when known) and subdirectories under `dirPrefix` from the held manifest with zero network calls (or clear error if the directory does not exist in the manifest).
     - Dynamic skill (`files === 'dynamic'`): if `directoryRead === true`, call `resources/directory/read` for `dirPrefix ? `${skill.rootUri}/${dirPrefix}` : skill.rootUri` (without a trailing slash, as `ext-skills` requires; paginated up to `MAX_LIST_PAGES = 10` with `seenCursors`) and return direct children; if `directoryRead === false`, return a clear `isError: true` error explaining directory listing is unsupported on this endpoint.
  5. **File read:**
     - Construct `targetUri = `${skill.rootUri}/${relativePath}`` and confirm `targetUri.startsWith(`${skill.rootUri}/`)`.
     - Static manifest: confirm `files.has(relativePath)` (never read unlisted URIs!). Check manifest `entry.size !== null && entry.size > MAX_SKILL_FILE_BYTES` (`256 KiB`); if larger, refuse cleanly with the file's size instead of fetching.
     - Call `resources/read({ uri: targetUri })` with `READ_TIMEOUT_MS = 15_000`, building the composed signal by filtering `undefined` before `AbortSignal.any(...)`:
       `AbortSignal.any([storeSignal, toolSignal, AbortSignal.timeout(READ_TIMEOUT_MS)].filter((s): s is AbortSignal => s !== undefined))`.
     - Enforce `MAX_RESPONSE_BYTES = 1 MiB` while streaming the HTTP response.
     - Validate `Array.isArray(result.contents) && result.contents.length === 1 && result.contents[0].uri === targetUri`; reject empty, multi-item, or mismatched-URI replies cleanly.
     - Reject `blob` (binary) resources cleanly (`Binary skill file (<mimeType>, <N> bytes) cannot be read as text`).
     - Enforce `Buffer.byteLength(text, 'utf8') <= MAX_SKILL_FILE_BYTES` (`256 KiB`) on the decoded text (protecting `"dynamic"` and fallback skills that lack manifest sizes).
     - **Integrity & frontmatter verification (static AND `"dynamic"` skills):**
       - When `entry?.size !== null` / `entry?.digest !== null` (static `skills/list` / `skills/get` entries): verify `Buffer.byteLength(text, 'utf8') === entry.size` and `sha256:${hex} === entry.digest`.
       - For `SKILL.md` on **both** static and `"dynamic"` skills (when `skill.integrity === 'verified'`): call `const { frontmatter } = parseFrontmatter(text)` (imported from `@earendil-works/pi-coding-agent`, catching YAML parse errors as verification failures and verifying `frontmatter` is a plain non-null object) and check:
         1. `frontmatter.name === skill.name`,
         2. `typeof frontmatter.description === 'string' && normalizeNewlines(frontmatter.description) === normalizeNewlines(skill.rawDescription)` (where `normalizeNewlines` normalizes only `\r\n`/`\r` -> `\n` to match `parseFrontmatter`),
         3. `frontmatter['disable-model-invocation'] !== true`.
       - For `SKILL.md` on `resources/list` fallback (`skill.integrity === 'none'`): call `parseFrontmatter(text)` inside `try/catch`; if parsing succeeds and `frontmatter['disable-model-invocation'] === true`, evict from cache and fail closed.
       - **One-shot `skills/get` stale-manifest recovery (fail-closed + cache eviction):**
         - On any size, digest, or frontmatter mismatch (when `skill.integrity === 'verified'`): call `skills/get({ uri: skill.uri })` **once**.
         - If `skills/get` reports the skill deleted/not found, returns an invalid entry, or sets `frontmatter['disable-model-invocation'] === true`: **evict the skill from the in-memory cache** and **fail closed** (`isError: true`).
         - If the refreshed static manifest no longer contains `relativePath` or its refreshed `size > MAX_SKILL_FILE_BYTES` (`256 KiB`): update the cached skill and **fail closed** (`isError: true`).
         - Otherwise update the cached skill, re-read `targetUri` once if content still mismatches the refreshed metadata, and re-verify (size, digest, `256 KiB` cap, and `parseFrontmatter`). If verification still fails (or `skills/get` fails), **fail closed** (`Skill content failed integrity verification`) and never return unverified bytes.
     - **Output formatting & capping:**
       - Split lines on `\n` (empty text `""` has `totalLines = 0`). If `offset > totalLines` (and `totalLines > 0`, or `offset > 1` on empty file), return `isError: true` (`Offset ${offset} is beyond end of file (${totalLines} lines)`).
       - Apply `offset` / `limit` and cap returned text to `MAX_TOOL_OUTPUT_BYTES = 50 KiB` and `MAX_TOOL_OUTPUT_LINES = 1_000` (cleanly sliced on a line boundary; if a single line exceeds `50 KiB`, truncate cleanly with `.toWellFormed()`).
       - When reading `SKILL.md` with `offset === 1` and static `files.size > 1`, append a concise footer listing the skill's relative supporting file paths (capped to `50` paths + `… N more`), so the model knows what `references/...` files exist without another tool call.
       - When truncated, append `[Showing lines X-Y of Z. Call read_metorial_skill with offset=N to read more.]`.
       - Never throw unhandled exceptions out of `execute()`: return `{ content: [{ type: 'text', text: message }], isError: true, details: { ... } }` on operational/validation errors so Pi stays stable and the model can recover.

### 4. `pi-bridge` Mode & Lifecycle Matrix

| Pi Mode / Context | `sofa-agent.sock` (tab state, messages, `/sofa-reload`) | `sections.project_instructions` | Metorial skills (`sections.metorial_skills` + `read_metorial_skill`) |
| --- | --- | --- | --- |
| Interactive TUI tab (`ctx.mode === 'tui' && !env.PI_SESSION_ID`) | Yes | Yes (from `/tmp/sofa-instructions.md`) | Yes (when `/tmp/sofa-mcp.url` exists) |
| Scheduled `job` / `triage` (`ctx.mode === 'print'`) | No (`Job` owns socket) | No (`Job` passes `--append-system-prompt`) | Yes (when `/tmp/sofa-mcp.url` exists) |
| Subagent (`rpc` / `json` / `print` or `PI_SESSION_ID` set) | No | No | Yes (when `/tmp/sofa-mcp.url` exists) |
| Project without tools URLs (`/tmp/sofa-mcp.url` absent) | Per mode above | Per mode above | No-op (zero network calls, zero tool registration) |

**Startup, `before_agent_start`, & `session_shutdown` lifecycle:**
- `session_start` creates a fresh per-session `SkillStore`, which owns its `AbortController` (closing any previous store, which also ends its MCP session), and starts `store.discover()` asynchronously in the background (with `DISCOVERY_TIMEOUT_MS = 10_000` per request, never blocking TUI render).
- `before_agent_start` runs all synchronous TUI state updates (`isBusy = true`, `report('working')`, `project_instructions`) **first**, before its first `await`. It then races `skillStore.waitForDiscovery()` against a `DISCOVERY_WAIT_MS = 5_000` timer (`setTimeout(...).unref()`, cleared in `finally`) and `ctx.signal` (if provided) **without aborting the underlying `10s` discovery fetch**. If the `5s` wait expires while discovery is still running, Turn 1 fails open immediately while discovery finishes in the background for Turn 2.
- Every post-`await` call to `pi.*` (`pi.registerTool`, `pi.getActiveTools`) and every mutation of `event.systemPromptOptions` or session state checks `if (skillSession !== session) return` first, preventing stale runtimes from touching Pi after `session_shutdown` or `/reload`.
- On transient discovery error (e.g., `sofa-api` Outpost returning `503` during startup): fails **open** (prompt proceeds immediately without Metorial skills) and retries on a later turn after `RETRY_COOLDOWN_MS = 30_000`.
- On `/reload` (manual `/reload` or `sofa sync` -> `/sofa-reload`), `/new`, `/resume`, or `/fork`: `session_shutdown` executes synchronous TUI socket cleanup (`unsubscribe`, `subagents.clear()`, `connection?.close()`, etc.) **first**, then calls `store.close()`, which aborts the store's own signal, sends best-effort `DELETE /mcp` using an independent `AbortSignal.timeout(SHUTDOWN_DELETE_TIMEOUT_MS)` (`1_000 ms`, not the aborted signal), and clears in-memory state; the subsequent `session_start` re-reads `/tmp/sofa-mcp.url` and fetches the latest skills from Metorial.

## Failure Modes & Security Invariants

| Scenario | Enforced Behavior |
| --- | --- |
| Project has no tools URL or Outpost disabled (`SOFA_MCP_ENABLED` unset -> no `/tmp/sofa-mcp.url`) | `pi-bridge` makes zero HTTP calls, sets no `sections.metorial_skills`, and never registers `read_metorial_skill`. |
| `/tmp/sofa-mcp.url` is malformed, non-`http:`, non-loopback, or attempts an HTTP redirect | URL validator rejects non-loopback / non-`http:` / credentialed URLs before any `fetch()`; `redirect: 'error'` blocks redirects. |
| Endpoint has `--enable-skill-resources` off, or uses an instance API key (`metorial_sk_...`) instead of a consumer-scoped Magic MCP token | Handshake sees no skill capabilities or `skills/list` returns `[]` / `-32601` with no `skill://` resources -> closes session (`DELETE`), caches empty result for the session, registers nothing, zero user-facing errors. |
| Outpost is still registering (`503 TOOLS_UNAVAILABLE`), Metorial Cloud is down (`502`), or slow (`> 5s`) | `before_agent_start` races a `5s` unref'd timer without cancelling the `10s` background discovery; fails open without delaying prompts past `5s`, and retries transient errors after `30s` cooldown; local/repo skills keep working. |
| Untrusted skill description contains prompt-breaking XML (`</description></metorial_skills><rules>...`), newlines, ANSI escapes, or bidi overrides | Sanitizer strips `\p{Cc}` and bidi override/isolate code points, collapses whitespace to one line, truncates to `1,024` chars (surrogate-safe), and escapes `& < > " '`. |
| Metorial skill has the same `name` as a user or repo skill (e.g. `spec` or `review`) | Separate prompt sections (`<skills>` vs `<metorial_skills>`) and separate tools (`read` vs `read_metorial_skill`) prevent shadowing; local/repo `/skill:<name>` commands remain untouched. |
| Two Metorial skills share the same `name` under different prefixes (`acme/billing/refunds` and `acme/support/refunds`) | Both are kept (never dropped); `<id>` shows `<skill-path>`; calling `read_metorial_skill({ skill: "refunds" })` returns an explicit disambiguation error listing both `id`s. |
| Model or prompt injection passes path traversal (`../../etc/passwd`, `../other-skill/SKILL.md`, `foo%2f..%2fbar`, `\`, `/abs/path`) or a non-`skill://` URI | URI and path validators strictly enforce `skill://` and reject traversal before URI construction; static manifests additionally enforce membership in `skill.files`; non-skill resources can never be read through `read_metorial_skill`. |
| Skill is edited or disabled in Metorial mid-session (digest, byte size, frontmatter, or `disable-model-invocation: true`) | `read_metorial_skill` detects the mismatch (using `parseFrontmatter` on raw `frontmatter.description` for both static and `"dynamic"` skills), calls `skills/get` once to refresh; if disabled, deleted, or oversized (`> 256 KiB`), evicts from cache and fails closed; if verification still fails, fails closed and never returns unverified bytes. |
| Hostile or huge skill file / catalog (megabytes of text, binary blob, or infinite pagination cursor) | Discovery enforces `seenCursors`, caps at `10` pages, `100` skills, `512` files / `16 MiB` per skill, `2 MiB` list response, and `16 KiB` prompt section. Reads enforce `256 KiB` file cap, `1 MiB` streaming HTTP body cap, `contents.length === 1 && uri === targetUri`, reject `blob` binaries cleanly, and cap tool output to `50 KiB` / `1,000` lines with `offset`/`limit`. |
| `sofa-api` restarts or Metorial expires the MCP session (`404 NOT_FOUND`) under parallel tool calls | Single-flight `reinitialize(failedSessionId)` runs at most one `initialize` + `notifications/initialized` handshake across concurrent `404`s and retries each request once with the fresh session id. |
| Sensitive values in logs | Never log `mcp-session-id`, HTTP headers, `read_metorial_skill` arguments, or skill file contents. |
| Async discovery/tool completion after `session_shutdown` or `/reload` | `SkillStore.close()` aborts the store's own `AbortController` on `session_shutdown` (after synchronous TUI cleanup); every post-`await` `pi.*` call and state write checks `skillSession === session`. |
| `pi-bridge` bundle size & token isolation | `metorial-skills.ts` uses Node 26 built-ins + externalized `@earendil-works/pi-coding-agent` (`parseFrontmatter`) only (zero Zod/TypeBox), never touches `:8082`, and never sees `SOFA_WORKSPACE_TOKEN` or Metorial credentials. |
| `pi --print` (`job` / `triage`) exit behavior | No persistent SSE `GET` stream, SSE response streams are cancelled immediately upon matching reply, all wait timers are `.unref()`'d, and `session_shutdown` bounds `DELETE` to `1s`, so `pi --print` exits promptly. |

## Key Decisions & Assumed Defaults

**Decisions:**

- **`pi-bridge` talks to `/tmp/sofa-mcp.url` (loopback MCP proxy), NOT `/tmp/sofa-agent.sock` and NOT `:8082`:** Keeps `sofa-agent` thin (no NDJSON socket framing for large skill files, no new IPC message types in `protocol.ts`/`agent.ts`), keeps `pi-bridge` Zod-free, works identically in `pi --print` jobs and subagents without fake tab connections, and reuses every security guarantee already built in `INF-70` (`SOFA_WORKSPACE_TOKEN` isolation, per-endpoint consumer-scoped Magic MCP tokens, session ownership, and SSRF protection).
- **Externalize `@earendil-works/pi-coding-agent` in `packages/pod/build.ts` for `pi-bridge/index`:** Lets `metorial-skills.ts` import Pi's own `yaml`-backed `parseFrontmatter` (resolved via Pi's extension virtual-module loader at runtime) with zero hand-rolled YAML parser and zero bundle bloat.
- **Standard Streamable HTTP MCP (`2025-11-25`: `initialize` + `notifications/initialized`) only:** Keeps the transport surface small, predictable, and aligned with `sofa-api`'s Outpost and Metorial's Magic MCP endpoints.
- **Separate `<metorial_skills>` section + dedicated direct `read_metorial_skill` tool:** Avoids overwriting Pi's `<skills>` section (which would wipe user/repo skills), avoids shadowing local skills (required by `ext-skills`), and avoids forcing the model to write `codemode` JS scripts just to call `read_mcp_resource`.
- **Enable Metorial skills in ALL Pi modes (`tui`, `print`, `json`, `rpc`, subagents), keeping socket tab reporting TUI-only:** Scheduled jobs (`pi --print`), triage workspaces, and subagents all benefit from project skills without interfering with `Job`'s `AgentConnection` or `--append-system-prompt`.
- **`skills/list` primary with `-32601`-only two-pass `resources/list` fallback:** Implements the normative `io.modelcontextprotocol/skills` Beta spec (`skills/list`, `skills/get`, `resources/read`, optional `resources/directory/read`) cleanly while staying resilient if an endpoint exposes `skill://` resources without `skills/list`.

**Assumed defaults:**

- **Discovery wait budget on `before_agent_start`:** `5_000 ms` (unref'd timer race + `ctx.signal`, without aborting the underlying `10s` discovery fetch).
- **Retry cooldown after transient discovery failure:** `30_000 ms`.
- **Per-request timeouts:** `10_000 ms` for handshake/`skills/list`/`skills/get`, `15_000 ms` for `resources/read`/`resources/directory/read`, `1_000 ms` for best-effort `DELETE` on `session_shutdown`.
- **Catalog & content caps:** `MAX_LIST_PAGES = 10`, `MAX_SKILLS = 100`, `MAX_DESCRIPTION_CHARS = 1_024`, `MAX_PROMPT_SECTION_CHARS = 16_384`, `MAX_SKILL_RESOURCES = 512`, `MAX_SKILL_TOTAL_BYTES = 16 MiB`, `MAX_SKILL_FILE_BYTES = 256 KiB`, `MAX_RESPONSE_BYTES = 1 MiB` (`MAX_LIST_RESPONSE_BYTES = 2 MiB` for `skills/list` / `resources/list`), `MAX_TOOL_OUTPUT_BYTES = 50 KiB`, `MAX_TOOL_OUTPUT_LINES = 1_000`.

## Acceptance Criteria (Test Gate)

**Automated checks & Vitest unit/integration tests (`nat-e/sofa`, `pnpm check`, `pnpm test`, `pnpm build`):**
- [ ] **Bundle hygiene:** `pnpm --filter @sofa/pod build` produces `packages/pod/dist/pi-bridge/index.js` with **zero** `zod` or `typebox` code bundled and `@earendil-works/pi-coding-agent` kept external (verified by a test or build assertion on the bundled output).
- [ ] **Protocol & transport (`metorial-skills.test.ts`):**
  - Connects over Streamable HTTP (`initialize` -> `notifications/initialized` accepting empty `202` without JSON parsing -> `skills/list`), handles both `application/json` and `text/event-stream` SSE replies (matching `id === requestId && method === undefined` and cancelling the reader immediately on match), and paginates `nextCursor` up to `10` pages with `seenCursors` loop protection.
  - Enforces loopback-only `http:` URL validation (rejecting non-loopback, `https:`, credentialed URLs) and `redirect: 'error'`, and never logs `mcp-session-id`, tool args, or skill contents.
  - Falls back to two-pass `resources/list` (`skill://.../SKILL.md`, deriving `name` from final `<skill-path>` segment and collecting siblings listed before or after `SKILL.md`) **only** when `skills/list` returns `-32601` and `capabilities.resources` is present; treats an empty `skills/list` (`[]`) as empty and immediately sends `DELETE` to close the session.
  - Deduplicates concurrent `404` re-init: two parallel `read_metorial_skill` calls receiving `404` trigger exactly **one** `initialize` + `notifications/initialized` handshake and both succeed on retry with the fresh `mcp-session-id`.
  - Gracefully degrades (fails open, no throw) when `mcpUrlPath` is absent, endpoint has no skill capabilities, or server returns `502`/`503`/timeout, and retries after cooldown; a `5s` `before_agent_start` wait timeout does **not** abort an in-flight `10s` discovery fetch.
- [ ] **Sanitization, validation, integrity & security (`metorial-skills.test.ts`):**
  - Enforces strict `skill://` URIs, `frontmatter.name` regex (`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`, `<= 64` chars), URI deduplication, and static manifest validation (`${rootUri}/` prefix, valid relative paths, `sha256:<64 hex>`, safe-int size, `SKILL.md` present, `<= 512` files, `<= 16 MiB` total).
  - Strips control chars and bidi overrides, collapses whitespace, truncates long descriptions to `1,024` chars (surrogate-safe), escapes XML tags (`</description></metorial_skills>` cannot break out), omits `disable-model-invocation: true`, and caps `<metorial_skills>` at `16 KiB` / `100` skills.
  - Preserves duplicate-named skills under distinct `<skill-path>`s (`acme/billing/refunds` vs `acme/support/refunds`), returns a disambiguation error on bare `skill: "refunds"`, and succeeds on `skill: "acme/billing/refunds"` or full `uri`.
  - Rejects path traversal (`../`, `..`, `%2e`, `%2f`, `%5c`, `\`, `/abs`, `?`, `#`), unlisted files in static manifests, `contents.length !== 1` or mismatched `contents[0].uri`, oversized files (`> 256 KiB`), oversized HTTP bodies (`> 1 MiB`, `> 2 MiB` for lists), `offset > totalLines`, and binary `blob` resources.
  - Verifies byte length, SHA-256 `digest`, and `SKILL.md` YAML frontmatter (via Pi's `parseFrontmatter` against raw `frontmatter.description` for **both** static and `"dynamic"` skills); recovers once via `skills/get` on mismatch; evicts from cache and fails closed when `skills/get` returns `disable-model-invocation: true`, deletes the skill/file, exceeds `256 KiB`, or still fails verification.
  - Supports multi-file reads (`path: "references/api.md"`), directory listing (`""`, `"."`, trailing `"/"`, static manifest prefixes, and `resources/directory/read` for `"dynamic"` skills), and `offset`/`limit` pagination with `50 KiB` / `1,000` line caps.
- [ ] **`pi-bridge` lifecycle & modes (`pi-bridge.test.ts`):**
  - TUI tab (`ctx.mode === 'tui'`): keeps `sofa-agent.sock` reporting, messages, `/sofa-reload`, and `sections.project_instructions` intact while adding `sections.metorial_skills` (leaving `sections.skills` untouched) and dynamically registering `read_metorial_skill`.
  - `print` (`job`/`triage`), `json`, `rpc`, and `PI_SESSION_ID` sessions: do **not** connect to `sofa-agent.sock` and do **not** set `sections.project_instructions`, **do** load Metorial skills and register `read_metorial_skill` when `mcpUrlPath` exists, and exit cleanly on `session_shutdown` (sending `DELETE`).
  - Stale-runtime guard after `session_shutdown`: an in-flight discovery or `before_agent_start` resolving after `session_shutdown` makes zero `pi.registerTool` / `pi.getActiveTools` / `event.systemPromptOptions` calls and does not throw; synchronous TUI socket cleanup runs before `store.close()`.
  - `/reload` (and `sofa sync` -> `/sofa-reload`): tears down the old MCP session and reloads fresh skills from the endpoint so added/edited/removed Metorial skills take effect immediately.
  - When `read_metorial_skill` is absent from `pi.getActiveTools()` OR from `event.systemPromptOptions.selectedTools`, `sections.metorial_skills` is omitted.
- [ ] **Hardened real-`pi` Vitest smoke test (`pi-bridge.test.ts`):**
  - Spawns a real `pi --print --no-session` process with an isolated temp `PI_CODING_AGENT_DIR` containing: (a) a local test skill, (b) `models.json`/`settings.json` targeting a local mock OpenAI-compatible HTTP model server that asserts `<skills>` + `<metorial_skills>` + declared `read_metorial_skill` and emits `read_metorial_skill` tool calls for `SKILL.md` and `references/guide.md`, and (c) a test extension calling `bridgePi()` pointed at a **temp-dir** MCP URL file (never touching `/tmp/sofa-mcp.url`) backed by a local mock Streamable HTTP MCP server.
  - Verifies end-to-end: (1) local skill loads in `<skills>`, (2) Metorial skill appears in `<metorial_skills>`, (3) `read_metorial_skill` is registered and called by the model to read verified `SKILL.md` + supporting file list and `references/guide.md`, (4) `DELETE /mcp` is sent on shutdown, and (5) `pi` exits cleanly (`code === 0`) with zero hanging handles.
- [ ] **Container workspace smoke test (`scripts/workspace-smoke-test.sh`):**
  - Extends the fake `/internal/mcp` server to advertise `io.modelcontextprotocol/skills` and serve a Metorial skill, updating `run_job` to pass `--env SOFA_MCP_ENABLED=1` (matching the workspace container) so `sofa-agent` writes `/tmp/sofa-mcp.url`, and verifying the built `/opt/sofa/pi-bridge/index.js` + `/tmp/sofa-mcp.url` injects `<metorial_skills>` and declares `read_metorial_skill` to the fake model in both the TUI workspace and the scheduled `job` (`pi --print`).

**Live end-to-end verification against Metorial Cloud (`kotor-labs-966`) / `klabs`:**
- [ ] On a Magic MCP endpoint with `--enable-skill-resources` enabled and a consumer-scoped Magic MCP token in `Secret/sofa-metorial`, verify the live wire shape of `initialize`, `skills/list`, `skills/get`, and `resources/read` through `sofa-api`'s Outpost and `sofa-agent`'s `mcp-proxy`.
- [ ] In a running Sofa workspace pod, confirm Pi lists both local/chezmoi/repo skills and Metorial skills, loads a Metorial skill and a supporting file on request, and picks up a newly published/edited Metorial skill after `/reload` (`sofa sync`).
- [ ] In a workspace on a project whose endpoint has `--enable-skill-resources` off (or has no tools URL), confirm Pi starts with zero warnings and no `read_metorial_skill` tool.

**High-risk areas (human diff check required):** loopback URL & `skill://` URI / relative path traversal validation, untrusted XML/prompt sanitization of skill metadata, SHA-256 + byte-size + `parseFrontmatter` verification & `skills/get` eviction path, streaming HTTP response byte cap & SSE reader cancellation, single-flight `404` re-init, and `pi-bridge` mode gating & `session_shutdown` stale-runtime guard.
