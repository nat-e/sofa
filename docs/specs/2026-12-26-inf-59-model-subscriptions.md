# Use my Claude, Codex and Gemini subscriptions in every workspace

**Status:** Approved  
**Date:** 2026-12-26  
**Ticket:** [INF-59](https://linear.app/kotor/issue/INF-59/use-my-claude-codex-and-gemini-subscriptions-in-every-workspace)

## Goal & Outcome

Nathan signs in to Claude (`anthropic`), OpenAI ChatGPT (`openai`), and Gemini (`google` via `@cortexkit/pi-antigravity-auth`) once with `sofa login <provider>`, independently of his Mac's `~/.pi/agent/auth.json`. The control plane (`sofa-api`) is the sole holder and refresher of OAuth refresh tokens, encrypted at rest in Postgres with AES-256-GCM and refreshed proactively under a per-provider single-refresher lock.

Every workspace pod (interactive tasks, desks, triage, and `pi --print` scheduled jobs) receives **access tokens only** (`refresh: ""`, or empty-token `"|<projectId>|<managedProjectId>"` for `google`) written atomically to `~/.pi/agent/auth.json` (`0600`) before Pi starts and updated live within milliseconds whenever the control plane refreshes a token or Nathan runs `sofa login` / `sofa logout`. A workspace runs for weeks across token refreshes with zero Pi restarts; a revoked or refused refresh stops retrying, surfaces at rank `0` in `sofa inbox`, sends one phone alert via `ntfy`, and recovers every running workspace as soon as Nathan runs `sofa login <provider>`.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Shared contract (`packages/contract/src/provider.ts`, `index.ts`):** additive `ProviderIdSchema` (`anthropic`, `openai`, `google`), `ProviderStatusStateSchema`, `ProviderStatusSchema`, `ProviderListResponseSchema`, `UpsertProviderCredentialsRequestSchema`, `PodProviderCredentialSchema`, and `PodProviderTokensResponseSchema`. `MIN_CLI_VERSION` stays as it is (`'0.3.0'` since `INF-81`).
  - **Database schema & migration (`apps/api/src/prisma/contract.prisma`, `apps/api/migrations/`):** standalone `ProviderToken` table (`provider` PK with `CHECK` constraint, `encryptedBlob`, `expiresAt`, `needsLogin`, `lastError`, `revision Uuid`, `updatedAt`); update `apps/api/test/empty-tables.ts`.
  - **Encryption, single-refresher store & background loop (`apps/api/src/provider-crypto.ts`, `provider-tokens.ts`, `database.ts`, `app.ts`, `inbox-store.ts`, `main.ts`):**
    - AES-256-GCM encryption (`SOFA_TOKEN_ENCRYPTION_KEY`, 64 hex chars / 32 bytes) with versioned envelope `v1:<iv>:<tag>:<ciphertext>`, exact 12-byte IV + 16-byte authTag verification, and provider-bound AAD.
    - Per-provider in-process singleflight + Postgres session advisory lock (`5901..5903` via `database.tryWithAdvisoryLock`, never holding a DB transaction open across HTTP calls) + optimistic `revision Uuid` guard so stale refreshes never overwrite a concurrent `sofa login` or `sofa logout` + `sofa login` (ABA-safe).
    - Proactive 5-minute background refresh loop (60 min lead for `anthropic`; 20 min lead for `openai` and `google`), permanent vs transient error classification, single transition alert (`alerter.notify({ kind: 'provider_login', provider })`), and rank-`0` `listProviderLoginNeeded` source in `inbox-store.ts`.
    - Per-workspace (`workspaceId`-keyed) waiter coordination for `?wait=1` long-poll delivery, wired into `onWorkspaceRevoked` and `SIGTERM`/`SIGINT` graceful shutdown (`close()` before server close; `providerTokens.drain(15_000)` -> `alerter.drain()` -> `database.close()`).
  - **Private & internal HTTP routes (`apps/api/src/provider-routes.ts`, `private-app.ts`, `internal-app.ts`):**
    - `:8081`: `GET /v1/providers`, `PUT /v1/providers/:provider`, `DELETE /v1/providers/:provider`.
    - `:8082`: `GET /internal/provider-tokens` (supports `If-None-Match` + `?wait=1` 25 s long-poll, authenticated strictly to `starting | running` workspaces — `401` for `prepare`, `sleeping`, `asleep`, `failed`, and `archived`; `503 PROVIDER_TOKENS_NOT_CONFIGURED` when `SOFA_TOKEN_ENCRYPTION_KEY` is unset).
  - **Pod token sync & atomic `auth.json` writer (`packages/pod/src/provider-tokens.ts`, `protocol.ts`, `agent.ts`, `agent-connection.ts`, `boot.ts`, `bin/boot.ts`, `job.ts`, `bin/sofa-agent.ts`):**
    - `sofa-agent` fetches initial tokens on startup in parallel with repo checkout/dotfiles and keeps `~/.pi/agent/auth.json` (`0600`) atomically updated via `.tmp` + `renameSync` (preserving any non-Sofa provider keys, leaving `auth.json` untouched on `503`, and skipping identical writes), using one clean `?wait=1` + `If-None-Match` loop matching `commands.ts`.
    - `writeWorkspace()` in `boot.ts` accepts optional `socketPath?: string` in `SetUpOptions` (passed from `bin/boot.ts` and `job.ts`; skipped when omitted) and awaits `ensureProviderTokens(socketPath)` after `bootDotfiles()` and before `startTmux()` (interactive workspaces) and `runPi()` (`job.ts` scheduled jobs & triage).
  - **CLI commands (`apps/cli/src/oauth-login.ts`, `providers.ts`, `terminal.ts`, `api.ts`, `cli.ts`):**
    - Native PKCE S256 OAuth browser + paste-fallback flow for all 3 providers (`sofa login <provider> [--no-browser] [--json]`) keeping refresh tokens strictly in memory (zero plaintext files on disk) and sending them over Tailscale HTTPS to `PUT /v1/providers/:provider`.
    - `sofa providers [--json]` (status table with zero token values) and `sofa logout <provider> [--json]`.
- **In scope (`nat-e/klabs`):**
  - Add `token-encryption-key` (`openssl rand -hex 32`) to `SopsSecret/sofa-api` (`k8s/components/sofa/secrets/sofa-api.yaml`, `Namespace/sofa` only).
  - Mount `SOFA_TOKEN_ENCRYPTION_KEY` (`optional: true` `secretKeyRef` to `Secret/sofa-api`) on the `sofa-api` container in `k8s/components/sofa/deployment_api.yaml` (never on `migrate`, `sofa-gateway`, or workspace pods).
  - Verified zero `CiliumNetworkPolicy` changes needed: `CiliumNetworkPolicy/sofa-api` already allows TCP `443` public HTTPS egress to all three provider token endpoints, TCP `8081` ingress from `sofa-gateway`, and TCP `8082` ingress from `sofa-workspaces`.
- **Out of scope:**
  - Additional unverified providers (e.g. `openai-codex`) or manual `POST /refresh` endpoints.
  - Sharing Sofa's managed OAuth session back to Nathan's local Mac (`INF-52` verified isolated second logins keep his Mac signed in).
  - API-key-based model providers (only subscription OAuth flows; any manual non-Sofa keys in `auth.json` are preserved untouched).
  - Multi-account pooling or CortexKit vault custody mode in workspace pods.
  - Changes to `images/workspace/pi.json` (already pins Pi `1.11.0`, `@gotgenes/pi-anthropic-auth@3.9.0`, and `@cortexkit/pi-antigravity-auth@3.2.14`) or `pi-bridge`.

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph mac ["Mac (Tailscale)"]
    CLI["sofa CLI\nsofa login / providers / logout\nNative PKCE + 127.0.0.1 callback\n(zero refresh tokens on disk)"]
  end

  subgraph oauth ["OAuth Providers (HTTPS 443)"]
    ANT["Anthropic\nplatform.claude.com"]
    OAI["OpenAI\nauth.openai.com"]
    GGL["Google\noauth2.googleapis.com"]
  end

  subgraph cp ["sofa-api (Node 26, ns: sofa)"]
    PRIV["private-app.ts (:8081)\nGET/PUT/DELETE /v1/providers"]
    INT["internal-app.ts (:8082)\nGET /internal/provider-tokens\n(ETag + ?wait=1 25s long-poll)"]
    MGR["provider-tokens.ts\nProviderTokenManager\n1. in-process singleflight\n2. PG advisory lock (5901..5903)\n3. 5m proactive refresh loop\n4. AES-256-GCM + AAD\n5. workspaceId-keyed waiters"]
    INBOX["inbox-store.ts\nprovider_login (rank 0)"]
    ALERTS["alerts.ts\nntfy: provider_login"]
    PRIV --> MGR
    INT --> MGR
    MGR -->|"needsLogin: false -> true"| ALERTS
  end

  PG[("Postgres 18\nProviderToken\n(AES-256-GCM ciphertext)")]
  SEC["Secret/sofa-api\nSOFA_TOKEN_ENCRYPTION_KEY\n(ns: sofa only)"]

  subgraph pod ["Workspace Pod ws-&lt;id&gt; (ns: sofa-workspaces)"]
    AGENT["sofa-agent\nprovider-tokens.ts\n(holds SOFA_WORKSPACE_TOKEN)"]
    AUTH["~/.pi/agent/auth.json (0600)\naccess tokens ONLY\n(no usable refresh token)"]
    PI["Pi (TUI / subagent / pi --print)\nre-reads auth.json on inode change"]
    AGENT -->|"atomic .tmp + renameSync"| AUTH
    PI -->|"reads on every request"| AUTH
  end

  CLI <-->|"interactive OAuth PKCE"| oauth
  CLI -->|"Tailscale HTTPS (PUT credentials)"| PRIV
  SEC -.->|"env (sofa-api only)"| MGR
  MGR <-->|"encryptedBlob + advisory lock"| PG
  INBOX -->|"needsLogin = true"| PG
  MGR <-->|"TCP 443 refresh_token"| oauth
  AGENT <-->|"TCP 8082 Bearer workspaceToken\naccess tokens only"| INT
```

```mermaid
sequenceDiagram
  participant User as Nathan (sofa CLI)
  participant OAuth as Provider OAuth
  participant API as sofa-api (ProviderTokenManager)
  participant PG as Postgres (ProviderToken)
  participant Agent as sofa-agent (pod)
  participant Pi as Pi (running tab)

  Note over API,PG: Normal proactive refresh (every 5m, 60m/20m before expiry)
  API->>PG: pg_try_advisory_lock(5901..5903) (no open txn)
  API->>PG: SELECT encryptedBlob, expiresAt, revision
  API->>OAuth: POST /oauth/token (refresh_token, 15s timeout)
  OAuth-->>API: 200 { access_token, refresh_token?, expires_in }
  API->>PG: UPDATE SET encryptedBlob, expiresAt, revision = newUuid WHERE revision = prev
  API->>PG: pg_advisory_unlock
  API-->>Agent: wake ?wait=1 -> 200 { providers (access only) } + ETag
  Agent->>Agent: atomic write .tmp (0600) + renameSync -> auth.json
  Pi->>Agent: next turn reads new inode, zero restart

  Note over User,Pi: Refused refresh & live recovery
  API->>OAuth: POST /oauth/token (refresh_token)
  OAuth-->>API: 400/401 invalid_grant
  API->>PG: UPDATE needsLogin = true, lastError, revision = newUuid WHERE revision = prev AND needsLogin = false
  API-->>User: ntfy alert (provider_login, name only) + inbox rank 0
  User->>OAuth: sofa login <provider> (PKCE browser / paste)
  OAuth-->>User: { access, refresh, expires_in, metadata }
  User->>API: PUT /v1/providers/<provider>
  API->>PG: UPSERT encryptedBlob, needsLogin = false, revision = newUuid
  API-->>Agent: immediate ?wait=1 wake -> 200 fresh access token
  Agent->>Agent: atomic replace auth.json
  Pi->>Agent: next turn succeeds without restart
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `packages/contract/src/provider.ts` | `ProviderIdSchema`, status/upsert/pod-token Zod 4 schemas | Import Node, HTTP, or Prisma; expose refresh tokens in status schemas |
| `apps/api/src/prisma/contract.prisma` | `ProviderToken` model (`revision Uuid`) & `CHECK` constraint | Store plaintext tokens or spread raw `ProviderToken` rows into API responses |
| `apps/api/src/provider-crypto.ts` | `SOFA_TOKEN_ENCRYPTION_KEY` startup parser, AES-256-GCM `encryptCredential` / `decryptCredential` with `v1:` envelope, 12-byte IV + 16-byte tag checks, and provider AAD | Log or echo the encryption key, IV/plaintext, or credentials in errors |
| `apps/api/src/provider-refresh.ts` | Per-provider OAuth refresh adapters (verified against Pi `1.11.0` & `@cortexkit/pi-antigravity-auth@3.2.14`), permanent vs transient classification | Follow redirects; put any part of an answer other than a safe error code in a reason |
| `apps/api/src/provider-tokens.ts` | In-process singleflight + Postgres session advisory lock, optimistic `revision` commits, 5-min loop, `ETag` + `workspaceId`-keyed `?wait=1` waiters, `revokeWorkspace`, graceful `close()` / `drain()` | Hold a Postgres transaction open during HTTP calls; follow redirects (`redirect: 'error'`); send refresh tokens to pods; retry after `needsLogin = true`; abort an already-sent rotation before persistence |
| `apps/api/src/provider-routes.ts`, `private-app.ts` | `:8081` `GET /v1/providers`, `PUT /v1/providers/:provider`, `DELETE /v1/providers/:provider` | Expose provider management on `:8080` or `:8082`; return access or refresh tokens in `/v1` responses |
| `apps/api/src/internal-app.ts`, `inbox-store.ts`, `main.ts` | `:8082` `GET /internal/provider-tokens` behind `authenticateWorkspace`, rank-`0` `listProviderLoginNeeded`, wiring `onProviderLoginNeeded` -> `alerter.notify`, `onWorkspaceRevoked` -> `providerTokens.revokeWorkspace`, and `SIGTERM` shutdown order | Allow `prepare` or revoked workspace tokens on `/internal/provider-tokens`; log noisy `304` long-polls; return `200 {}` when encryption is unconfigured |
| `packages/pod/src/provider-tokens.ts`, `agent.ts`, `boot.ts`, `bin/boot.ts`, `job.ts`, `bin/sofa-agent.ts` | Boot + `?wait=1` token sync loop, atomic `0600` `auth.json` merge/replace, `sync-tokens` Unix-socket RPC awaited by `writeWorkspace()` when `socketPath` is set | Write `SOFA_WORKSPACE_TOKEN` to disk; clobber non-Sofa entries or wipe `auth.json` on `503`; block workspace boot indefinitely if no providers are logged in |
| `apps/cli/src/oauth-login.ts`, `providers.ts`, `terminal.ts`, `api.ts`, `cli.ts` | Native PKCE OAuth login (all 3 providers, `127.0.0.1` loopback + manual paste, `--no-browser`), `sofa providers`, `sofa login`, `sofa logout` | Write plaintext refresh tokens to disk; depend on a local `pi` binary; write prompts to `stdout`; run login when `!terminal.canPrompt` |
| `klabs/k8s/components/sofa/` | `token-encryption-key` in `SopsSecret/sofa-api` and optional `SOFA_TOKEN_ENCRYPTION_KEY` env on `sofa-api` container | Mount `sofa-api` secret in `sofa-workspaces`, `sofa-gateway`, or `migrate` initContainer |

## Verified OAuth Provider Details

All three OAuth flows were verified directly against the installed Pi `1.11.0` (`@earendil-works/pi-ai` & `@earendil-works/pi-coding-agent`) and `@cortexkit/pi-antigravity-auth@3.2.14` (`@cortexkit/antigravity-auth-core`) implementations, plus the live `INF-52` tests:

| Provider (`auth.json` key) | Refresh owner in Pi | Token endpoint & content type | Refresh body | Measured TTL & rotation (`INF-52`) | Required metadata stored & sent to pods | Pod `auth.json` `refresh` field | Refresh lead time |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `anthropic` | Pi built-in `anthropicOAuth` (`@gotgenes/pi-anthropic-auth@3.9.0` omits `oauth` and shapes requests only) | `POST https://platform.claude.com/v1/oauth/token` (`application/json`) | `{ grant_type: "refresh_token", client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e", refresh_token }` | ~8 h (`475 m`); **rotates** `refresh_token` | None | `""` | `60 min` |
| `openai` | Pi built-in `openaiChatGPTOAuth` (`gpt-6.2-sol`, `gpt-6.3-astra`) | `POST https://auth.openai.com/api/accounts/oauth/token` (`application/x-www-form-urlencoded`) | `grant_type=refresh_token`, `client_id=<stored clientId>`, `refresh_token`, `resource=https://api.openai.com/v1` | ~1 h (`57 m`); **rotates** `refresh_token`; must preserve `chatgpt.tokens.use.direct` scope | `clientId` (dynamically issued at login), `scopes` | `""` | `20 min` |
| `google` | `@cortexkit/pi-antigravity-auth@3.2.14` (`antigravity-gemini-4-neon`, local mode in pods) | `POST https://oauth2.googleapis.com/token` (`application/x-www-form-urlencoded`) | `grant_type=refresh_token`, `refresh_token=<bare token>`, `client_id`, `client_secret` (public desktop Antigravity client credentials from `@cortexkit/antigravity-auth-core`) | ~1 h (`60 m`); **reuses** `refresh_token` (may omit `refresh_token` in response -> keep existing) | `projectSegments` (non-secret two-segment `"<projectId>\|<managedProjectId>"`, e.g., `"<projectId>\|<projectId>"`) | `""` or `"\|<projectId>\|<managedProjectId>"` (**empty token before first `\|`**) | `20 min` |

**Two subtle behaviors verified in Pi `1.11.0` & `@cortexkit/pi-antigravity-auth@3.2.14`:**
1. **Pi's 5-minute refresh trigger (`@earendil-works/pi-ai/dist/auth/resolve.js`):** `DEFAULT_OAUTH_MINIMUM_VALIDITY_MS = 5 * 60 * 1000`. Pi treats a stored OAuth token as expiring whenever `Date.now() + 5 min >= credential.expires` and calls `oauth.refresh(...)` (which fails cleanly in pods because no usable refresh token is present). Applying a single 60-second clock-skew buffer at token mint time (CLI exchange or API refresh: `now + expires_in * 1000 - 60_000`) and proactively refreshing at **60 min** (`anthropic`) / **20 min** (`openai`, `google`) guarantees every pod receives a fresh token at least 15 minutes before Pi's 5-minute threshold.
2. **Google Antigravity two-segment packed `refresh` (`@cortexkit/antigravity-auth-core/dist/auth.js`, `project.js`):** `parseRefreshParts(auth.refresh)` splits on `|` into `[refreshToken, projectId, managedProjectId]`, and `project.js` short-circuits immediately when `parts.managedProjectId` is truthy (`if (parts.managedProjectId) return { auth, effectiveProjectId: parts.managedProjectId }`). Storing two segments `"<projectId>|<managedProjectId>"` (normalizing a single `<projectId>` to `"<projectId>|<projectId>"` on `PUT /v1/providers/google`) and delivering `refresh: projectSegments ? "|" + projectSegments : ""` guarantees `parts.refreshToken === ""` (zero refresh secret on pods) AND populates `parts.managedProjectId` so workspace pods make **zero `loadCodeAssist` calls**.

## Data Model & Interfaces

### 1. Database Schema (`apps/api/src/prisma/contract.prisma`)

```prisma
/// An OAuth subscription whose tokens Sofa refreshes and shares with workspace pods.
model ProviderToken {
  /// One of `anthropic`, `openai`, `google`.
  provider      String             @id
  /// Versioned AES-256-GCM ciphertext (`v1:<iv>:<tag>:<ciphertext>`) of the JSON credentials.
  encryptedBlob String
  /// When the stored access token expires (real expiry minus a 60 s clock-skew margin).
  expiresAt     DateTime
  /// True after the provider refused a refresh (`invalid_grant` / `401`), until `sofa login`.
  needsLogin    Boolean            @default(false)
  /// Sanitized single-line summary of the last refresh error (never contains tokens or raw bodies).
  lastError     String?
  /// Fresh UUID generated on every `PUT` and every refresh/needsLogin commit (ABA-safe guard & ETag input).
  revision      Uuid
  updatedAt     temporal.UpdatedAt

  @@check(expression: sql`provider IN ('anthropic', 'openai', 'google')`, name: "provider_token_provider_valid")
}
```

- Using `revision Uuid` (fresh `randomUUID()` generated on every `PUT`, refresh commit, and `needsLogin` transition) eliminates both the integer-reset ABA race (`logout` + `login` during an in-flight refresh) and `ETag` collisions across `logout` + `login` between pod polls.
- `apps/api/test/empty-tables.ts` updates `TRUNCATE` to `TRUNCATE "Project", "ProviderToken" CASCADE` (`INF-81` dropped `Settings`).

### 2. Encryption at Rest (`apps/api/src/provider-crypto.ts`)

- **Env var:** `SOFA_TOKEN_ENCRYPTION_KEY` (optional on startup for clean dev/test and staged `klabs` rollout).
  - Unset or `""`: returns `null` (provider token manager disabled; both `/v1/providers*` and `/internal/provider-tokens` return `503 PROVIDER_TOKENS_NOT_CONFIGURED`).
  - Set and invalid (must match `/^[0-9a-fA-F]{64}$/` — 32 raw bytes): throws a startup `Error` (`Invalid SOFA_TOKEN_ENCRYPTION_KEY: it must be 64 hexadecimal characters (32 bytes)`), **never echoing the value**.
- **Envelope:** `v1:<iv_base64url>:<authTag_base64url>:<ciphertext_base64url>` using `aes-256-gcm` with `{ authTagLength: 16 }`, a fresh 12-byte `randomBytes(12)` IV on every write, and Additional Authenticated Data `Buffer.from(\`sofa:provider-token:v1:${provider}\`)` binding the ciphertext to its primary-key row.
- **Strict decrypt validation:** require exact `v1` prefix and 4 colon-separated parts, decode `iv` and `authTag` and assert `iv.length === 12` and `authTag.length === 16` before calling `createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })` with the provider AAD. Reject any length, prefix, AAD, or tag mismatch.
- **Encrypted JSON payload (`StoredProviderCredential`):**
  ```ts
  interface StoredProviderCredential {
    access: string;
    refresh: string; // bare refresh token (for google, always stripped of |projectSegments)
    clientId?: string;
    scopes?: string[];
    projectSegments?: string; // normalized two-segment "<projectId>|<managedProjectId>" for google
  }
  ```

### 3. Shared Contract (`packages/contract/src/provider.ts`)

Strictly additive (`MIN_CLI_VERSION` stays as it is, `'0.3.0'` since `INF-81`). `packages/contract/src/oauth.ts` (`@sofa/contract/oauth`) has the token URLs and OAuth clients that the API and the CLI share:

```ts
export const ProviderIdSchema = z.enum(['anthropic', 'openai', 'google']);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const ProviderStatusStateSchema = z.enum([
  'ready',
  'expiring',
  'needs_login',
  'not_configured',
]);
export type ProviderStatusState = z.infer<typeof ProviderStatusStateSchema>;

export const ProviderStatusSchema = z.object({
  provider: ProviderIdSchema,
  status: ProviderStatusStateSchema,
  expiresAt: z.iso.datetime().nullable(),
  lastError: z.string().nullable(),
  updatedAt: z.iso.datetime().nullable(),
});
export type ProviderStatus = z.infer<typeof ProviderStatusSchema>;

export const ProviderListResponseSchema = z.object({
  providers: z.array(ProviderStatusSchema),
});
export type ProviderListResponse = z.infer<typeof ProviderListResponseSchema>;

export const UpsertProviderCredentialsRequestSchema = z.strictObject({
  access: z.string().min(1).max(16_384),
  refresh: z.string().min(1).max(16_384),
  expiresAt: z.iso.datetime(),
  clientId: z.string().min(1).max(512).optional(),
  scopes: z.array(z.string().min(1).max(256)).max(64).optional(),
  projectSegments: z.string().max(1024).optional(),
});
export type UpsertProviderCredentialsRequest = z.infer<
  typeof UpsertProviderCredentialsRequestSchema
>;

export const PodProviderCredentialSchema = z.object({
  type: z.literal('oauth'),
  access: z.string().min(1),
  refresh: z.string(),
  expires: z.number().int().positive(),
  clientId: z.string().optional(),
  scopes: z.array(z.string()).optional(),
});
export type PodProviderCredential = z.infer<typeof PodProviderCredentialSchema>;

export const PodProviderTokensResponseSchema = z.object({
  providers: z.partialRecord(ProviderIdSchema, PodProviderCredentialSchema),
});
export type PodProviderTokensResponse = z.infer<typeof PodProviderTokensResponseSchema>;
```

**Exact `ProviderStatusStateSchema` derivation & clock-skew rules:**
- **Status mapping:**
  - No row in `ProviderToken` -> `'not_configured'`.
  - `row.needsLogin === true` -> `'needs_login'`.
  - `!row.needsLogin && row.expiresAt.getTime() <= now + refreshLeadMs` -> `'expiring'` (includes already-expired rows during a transient upstream outage).
  - Otherwise (`!row.needsLogin && row.expiresAt.getTime() > now + refreshLeadMs`) -> `'ready'`.
- **Clock-skew buffer (single subtraction):** CLI code exchange (`oauth-login.ts`) and API token refresh (`provider-tokens.ts`) each compute `expiresAt = now + expires_in * 1000 - 60_000`. `PUT /v1/providers/:provider` validates `expiresAt > now` and stores `expiresAt` **as sent** (never subtracting a second 60 seconds).

### 4. Single-Refresher Lock, Proactive Loop & Error Handling (`apps/api/src/provider-tokens.ts`)

1. **Two-tier lock (zero long transactions):**
   - **In-process singleflight (`inFlight: Map<ProviderId, Promise<void>>`):** concurrent refresh triggers for the same provider (e.g., booting pods + background loop) share one promise and issue **one** upstream HTTP call.
   - **Per-provider Postgres session advisory lock (`PROVIDER_REFRESH_LOCKS` in `database.ts`):** `anthropic: 5901`, `openai: 5902`, `google: 5903`, acquired with `database.tryWithAdvisoryLock(lockKey, task)` (no open DB transaction during the up-to-15 s HTTP call!). If another process holds the lock (`tryWithAdvisoryLock` returns `false`), wait briefly (e.g., 500 ms, up to 3 checks) and re-read the DB row without calling the upstream provider.
2. **Double-checked rotation & optimistic `revision` commit:**
   - Inside the advisory lock: read `ProviderToken` row. If closing, missing, `needsLogin === true`, or `expiresAt - now > refreshLeadMs`, return immediately. Decrypt `encryptedBlob` (if decryption fails for this row, log a redacted `error` with provider name only and skip without aborting other providers).
   - Call the provider's token endpoint with `AbortSignal.timeout(15_000)` and `redirect: 'error'`. Do **not** cancel an already-started HTTP refresh on caller abort or `SIGTERM` (the provider may have already rotated the refresh token).
   - Commit right after the HTTP response returns (up to 3 tries, 1 s apart, if Postgres does not answer, as a rotated refresh token would be lost), using `WHERE provider = $1 AND revision = $2` in every branch:
     - **Success (`200` + valid fields):** compute `expiresAt = now + expires_in * 1000 - 60_000`, re-encrypt `{ access, refresh: newRefresh, ...metadata }` with a new 12-byte IV, and run `UPDATE ProviderToken SET encryptedBlob = $3, expiresAt = $4, needsLogin = false, lastError = null, revision = $5 WHERE provider = $1 AND revision = $2` (fresh `randomUUID()` for `$5`). If `count === 0` (Nathan ran `sofa login` or `sofa logout` mid-refresh), discard the stale refresh and log `info`. Otherwise clear backoff and wake all `?wait=1` waiters with `'changed'`.
     - **Permanent refusal (`status === 400 || status === 401`, or JSON `403` carrying an OAuth refusal error such as `invalid_grant`, `invalid_token`, `unauthorized_client`, `invalid_client`, `access_denied`, `refresh_token_reused`, `refresh_token_expired`, `refresh_token_revoked`):**
       - `UPDATE ProviderToken SET needsLogin = true, lastError = $3, revision = $4 WHERE provider = $1 AND revision = $2 AND needsLogin = false` (fresh `randomUUID()` for `$4`, sanitized summary `<= 200` chars for `$3`).
       - Only when `count > 0` (strict `false -> true` transition on the same revision): invoke `onProviderLoginNeeded({ provider })` -> `alerter.notify({ kind: 'provider_login', provider })` **once**, wake waiters with `'changed'`, and stop retrying until `sofa login <provider>`.
     - **Transient failure (network error, timeout, `408`, `429`, `5xx`, or non-JSON `403` WAF block):**
       - Never set `needsLogin = true` and never send an alert.
       - Run `UPDATE ProviderToken SET lastError = $3 WHERE provider = $1 AND revision = $2` (leaving `encryptedBlob`, `expiresAt`, `needsLogin`, and `revision` untouched).
       - **Only when `count > 0`:** apply per-provider in-memory exponential backoff (`30 s -> 1 m -> 2 m -> 5 m`, cleared on success, `PUT`, or `DELETE`), and try again as soon as it ends, without waiting for the next sweep. If `count === 0`, a concurrent `PUT`/`DELETE` replaced the row — do not apply backoff.
   - **Zero-secret logging rule:** never log raw upstream error bodies, request bodies, `access`, `refresh`, ciphertext, or `SOFA_TOKEN_ENCRYPTION_KEY`. Parse only the short OAuth `error` code (e.g., `invalid_grant`) and HTTP status.
3. **Keyed `?wait=1` waiters (`Map<string, (reason: WaiterWakeup) => void>`):**
   - Keyed by `workspaceId` (matching `WorkspaceSyncCoordinator` in `sync.ts`). If the same `workspaceId` opens a new `?wait=1` request, the previous waiter resolves immediately with `'timeout'` before registering the new one.
   - Explicit wakeup reasons (`type WaiterWakeup = 'changed' | 'revoked' | 'closed' | 'timeout'`):
     - `notifyChanged()` (called on `PUT`, `DELETE`, refresh commit, or `needsLogin` transition): resolves all waiters with `'changed'`.
     - `revokeWorkspace(workspaceId)` (wired into `onWorkspaceRevoked` in `main.ts`): resolves that workspace's waiter with `'revoked'`.
     - `close()`: sets `isClosing = true` (refusing to start any new refreshes), clears the 5-minute periodic refresh timer, and resolves all waiters with `'closed'`.
     - 25-second hold timer or client `AbortSignal`: resolves that waiter with `'timeout'`.
4. **Proactive refresh schedule & `SIGTERM` shutdown order:**
   - `ProviderTokenManager.start()` runs an immediate check once Postgres is ready, then runs every `SOFA_PROVIDER_REFRESH_INTERVAL_MS` (default `300_000` = 5 min).
   - On `SIGTERM`/`SIGINT` in `main.ts` (preserving `alerter.drain()` -> `database.close()`):
     1. Call `syncs.close()` and `providerTokens?.close()` **before** `Promise.all([publicServer.close(), closeServer(privateServer), closeServer(internalServer)])` — wakes all `?wait=1` pod connections immediately with `304` + `Connection: close`, clears the 5-min timer, and refuses starting new refreshes.
     2. `await reconciler.stop()` and `await stopJobQueue(boss)`.
     3. `await providerTokens?.drain(15_000)` — awaits any already-in-flight upstream HTTP refresh (up to 15 s) so rotated refresh tokens are persisted and any `provider_login` alert is enqueued.
     4. `await alerter.drain()` — flushes all alerts (including any enqueued by step 3).
     5. `await database.close()` — closes Postgres last.
5. **Inbox wiring (`apps/api/src/inbox-store.ts`):**
   - Add `listProviderLoginNeeded` to `SOURCES` (returns `kind: 'provider_login'`, `id: provider`, `name: provider`, `project: null`, `workspaceKind: null`, `detail: toDetail(lastError) ?? 'Login expired'`, `since: updatedAt.toISOString()`). Rank `0` in `URGENCY`, `alerter` style (`priority: 'high'`, `tag: 'key'`), and CLI `ACTION` (`sofa login <name>`) are already in place from `INF-77`.

### 5. HTTP Endpoints

#### Private API (`:8081`, behind `requireSupportedCli`, `apps/api/src/provider-routes.ts`)

Add `'PROVIDER_TOKENS_NOT_CONFIGURED'` to `ApiErrorCode` in `apps/api/src/app.ts`. Every `/v1/providers/:provider` route validates `:provider` against `ProviderIdSchema` and returns `400 VALIDATION_ERROR` for unknown provider IDs.

| Method & Path | Behavior | Responses |
| --- | --- | --- |
| `GET /v1/providers` | Returns status for all 3 providers (`anthropic`, `openai`, `google`) in fixed order without decrypting `encryptedBlob`. Zero token values. | `200 ProviderListResponse`, `503 PROVIDER_TOKENS_NOT_CONFIGURED` |
| `PUT /v1/providers/:provider` | Validates `:provider`, request body, `expiresAt > now` (stored as sent with no second skew subtraction), and provider-specific rules:<br>- `openai`: requires `clientId` and `chatgpt.tokens.use.direct` in `scopes`.<br>- `google`: splits `refresh` on the **first** `|` (`bareRefresh`, `embeddedSegments`); rejects empty `bareRefresh` (e.g., `"|proj"`) and `claustrum-tombstone:v1:` with `400 VALIDATION_ERROR`, as well as an `access` equal to `bareRefresh` or project segments that contain it. Precedence for `projectSegments`: explicit non-empty `body.projectSegments` overrides `embeddedSegments`; falls back to `embeddedSegments` when omitted/empty. Validates non-empty `projectSegments` (1 or 2 non-empty `|`-separated IDs, rejecting empty/extra segments) and normalizes a single `<projectId>` to `"<projectId>|<projectId>"`.<br>Encrypts with fresh IV & upserts (`needsLogin: false, lastError: null, revision: randomUUID()`), clears backoff, and wakes `?wait=1` waiters with `'changed'`. | `200 ProviderStatus`, `400 VALIDATION_ERROR`, `503 PROVIDER_TOKENS_NOT_CONFIGURED` |
| `DELETE /v1/providers/:provider` | Validates `:provider`. Deletes the `ProviderToken` row, clears backoff, and wakes `?wait=1` waiters with `'changed'` so `sofa-agent` removes that provider from `auth.json`. | `200 ProviderStatus` (`status: 'not_configured'`), `400 VALIDATION_ERROR`, `404 NOT_FOUND`, `503 PROVIDER_TOKENS_NOT_CONFIGURED` |

#### Internal API (`:8082`, behind `authenticateWorkspace`, `apps/api/src/internal-app.ts`)

Add `'/internal/provider-tokens'` to `quietPaths` in `createInternalApp` (matching `'/internal/commands'`).

| Method & Path | Auth | Behavior | Responses |
| --- | --- | --- | --- |
| `GET /internal/provider-tokens` (optional `?wait=1`, `If-None-Match`) | `Bearer <workspaceToken>` (`starting \| running` only; `prepare` & revoked -> `401`) | If `providerTokens === null` (`SOFA_TOKEN_ENCRYPTION_KEY` unset): returns `503 PROVIDER_TOKENS_NOT_CONFIGURED`.<br>**Non-blocking `!wait` refresh policy:** on `!wait`, checks each non-`needsLogin` row: (a) providers inside Pi's 5-minute threshold (`expiresAt - now <= 5 min`) are refreshed **in parallel** via `Promise.allSettled`, awaited up to `8_000 ms` (underlying refresh keeps running if the cap elapses so rotations are never dropped); (b) providers in the proactive 20–60 min window (`5 min < expiresAt - now <= refreshLeadMs`) trigger an **asynchronous** fire-and-forget refresh whose result arrives shortly over `?wait=1`.<br>**Snapshot, filtering & resilience:** reads rows, omits **any** row with `expiresAt <= now` (never delivers an expired access token; still delivers `needsLogin` tokens whose `expiresAt > now` until expiry), and if a single row fails AES-GCM decryption, logs a redacted `error` and skips that row without failing healthy providers. Computes deterministic `ETag` (quoted SHA-256 of sorted `provider:revision:needsLogin:expiredFlag`, where `expiredFlag` is `"1"` if `expiresAt <= now` else `"0"`).<br>**`If-None-Match` & `?wait=1`:** if `If-None-Match` matches and `!wait`, returns `304`. If `wait=1`, registers waiter keyed by `workspace.id` (25 s hold) and handles wakeup: `'revoked'` -> `401 UNAUTHORIZED`, `'closed'` -> `304` + `Connection: close`, `'timeout'` -> `304`, `'changed'` -> re-read snapshot and return `200` + new `ETag` (or `304` if unchanged).<br>**Leak-check boundary (`Cache-Control: no-store`):** before sending `200`, verifies for every emitted provider: (1) **structural check** (`entry.refresh === ""` for `anthropic`/`openai`; `entry.refresh === "" \|\| entry.refresh.startsWith("|")` for `google`, plus `entry.refresh !== stored.refresh` and `entry.access !== stored.refresh`), and (2) **substring check** that the serialized JSON does not contain `stored.refresh` for any stored refresh token with `length >= 8`. | `200 PodProviderTokensResponse` + `ETag`, `304 Not Modified`, `401 UNAUTHORIZED`, `503 PROVIDER_TOKENS_NOT_CONFIGURED` |

### 6. Pod Delivery & Atomic `auth.json` Writer (`packages/pod`)

**Strict timeout ordering:**
- **Initial sync (`!wait`):** API `!wait` urgent-refresh wait cap (`8_000 ms`) < pod `syncOnce()` overall budget (`15_000 ms`, `10_000 ms` per attempt, up to 2 attempts with `500 ms` backoff within remaining budget) < boot `sync-tokens` Unix-socket RPC timeout (`20_000 ms`).
- **Long-poll (`?wait=1`):** API `?wait=1` hold (`25_000 ms`) < pod `follow()` HTTP timeout (`35_000 ms`, matching `commands.ts`).

- **`packages/pod/src/provider-tokens.ts` (`ProviderTokenFollower`):**
  - Started by `bin/sofa-agent.ts` immediately when `sofa-agent` launches (in parallel with `boot.ts` repo checkout and dotfiles).
  - **`syncOnce()`:** calls `GET ${apiUrl}/internal/provider-tokens` within the `15_000 ms` overall budget (non-fatal if unreachable or `503`).
    - On `503` (`PROVIDER_TOKENS_NOT_CONFIGURED`): logs once and leaves `~/.pi/agent/auth.json` **untouched** (does not delete existing keys).
    - On `401`: stops with `RevokedTokenError`.
    - On `200`: saves `ETag` and merges into `~/.pi/agent/auth.json` atomically:
      1. Ensures `~/.pi/agent` exists (`mode: 0o700`).
      2. Reads existing `auth.json` (falling back to `{}` on `ENOENT` or corrupt JSON) and preserves all keys outside `ProviderIdSchema.options` (`anthropic`, `openai`, `google`).
      3. Sets every returned provider entry and deletes any managed provider key absent from the response (so `sofa logout` or token expiry immediately strips credentials).
      4. Compares serialized JSON (`JSON.stringify(next, null, 2) + '\n'`) against existing file content; skips write when byte-identical (avoids redundant inode churn).
      5. Writes `~/.pi/agent/.auth.json.<pid>.<randomHex>.tmp` (`mode: 0o600`), then `renameSync(tmpPath, authPath)`. Cleans up `.tmp` on error.
  - **Background loop (`follow()`):** one clean loop shared with `commands.ts` (`follow.ts`), calling `GET /internal/provider-tokens?wait=1` with `If-None-Match: <lastEtag>` (`timeoutMs = 35_000`).
    - On `200`: updates `lastEtag` and runs the atomic merge; resets retry delay.
    - On `304`: resets retry delay and loops immediately (naturally re-syncing within <= 25 s across API restarts without any extra expiry timer).
    - On `401`: stops cleanly (`RevokedTokenError`).
    - On `503` or transient network/5xx errors: leaves `auth.json` untouched and retries with capped exponential backoff (`1 s -> 15 s`, or `close()` exits cleanly).
- **Boot & scheduled-job ordering (`protocol.ts`, `agent.ts`, `agent-connection.ts`, `boot.ts`, `bin/boot.ts`, `job.ts`):**
  - Add `{ type: 'sync-tokens' }` to `AgentMessage` and `{ ok: true } | AgentError` (`SyncTokensReply`) to `protocol.ts`.
  - In `agent.ts`: handling `{ type: 'sync-tokens' }` awaits the in-flight `initialSync` promise (or triggers `syncOnce()` if it has not started or has failed) and replies `{ ok: true }` (or `{ ok: false, ... }`).
  - Add optional `socketPath?: string` to `SetUpOptions` in `boot.ts`. Pass `socketPath: SOCKET_PATH` from `bin/boot.ts` (`setUpWorkspace`) and `socketPath` from `job.ts` (`Job.execute()`).
  - In `writeWorkspace()` (`boot.ts`): when `socketPath` is defined, call `await ensureProviderTokens(socketPath)` (`timeoutMs = 20_000`) **after** `bootDotfiles()` and **before** returning (i.e., before `startTmux()` in `setUpWorkspace()` and before `sendReady()` / `runPi()` in `Job.execute()`). When `socketPath` is omitted (such as `boot.test.ts`), skip token sync cleanly. Errors are logged and non-fatal so workspaces remain attachable even before Nathan logs in. `SOFA_WORKSPACE_TOKEN` remains strictly inside `sofa-agent`.

### 7. CLI Flow & Native PKCE Contracts (`apps/cli/src/oauth-login.ts`, `providers.ts`, `terminal.ts`, `api.ts`, `cli.ts`)

**Commands:**

| Command | Behavior |
| --- | --- |
| `sofa providers [--json]` | Calls `GET /v1/providers` (live, never cached). Prints `PROVIDER`, `STATUS`, `EXPIRES` (`in 7h`, `in 42m`, `expired`, `-`), `DETAIL` (`-` or sanitized `lastError`), or raw JSON on `stdout` with `--json`. |
| `sofa login <provider> [--no-browser] [--json]` | 1. Fails fast with a `CliError` when `!terminal.canPrompt`.<br>2. Validates `<provider>` against `ProviderIdSchema` (helpful error listing `anthropic, openai, google`).<br>3. Preflights `GET /v1/providers` so an unreachable API or missing `SOFA_TOKEN_ENCRYPTION_KEY` fails fast before binding a port or opening a browser.<br>4. Runs native PKCE S256 OAuth flow (exact per-provider contracts below), writing all URLs, instructions, and prompts strictly to `stderr` via `Terminal` (`terminal.notify(...)` and a new `terminal.promptLine(message, signal)` backed by `stderr`), so `--json` keeps `stdout` pure JSON.<br>5. Exchanges the authorization code in memory (zero files written to disk), sends `PUT /v1/providers/<provider>` over Tailscale HTTPS, and prints confirmation (`Logged in to <provider> (expires in ~8h). Running workspaces updated.`) or raw `ProviderStatus` JSON with `--json`. |
| `sofa logout <provider> [--json]` | Validates `<provider>`, calls `DELETE /v1/providers/<provider>`, and prints confirmation (`Logged out of <provider>. Running workspaces updated.`) or raw JSON with `--json`. |

**Shared native PKCE runtime rules (`oauth-login.ts`):**
- **Loopback server:** always binds strictly to `'127.0.0.1'` (never `0.0.0.0` or `::`), enforces exact callback path, verifies exact `state` equality, answers with a minimal static HTML completion page, and always runs `server.close(); server.closeAllConnections();` in `finally` on completion, error, `SIGINT`, or login timeout (`5 min`).
- **Fixed-port `EADDRINUSE`:** for fixed-port providers (`openai` port `1455`, `google` port `51121`), `EADDRINUSE` fails fast with a clear `CliError` (e.g., telling Nathan to finish/cancel any other `pi` or Codex CLI login holding that port) rather than continuing into a state mismatch. For `anthropic`, tries `127.0.0.1:53692` and falls back to `127.0.0.1:0` (failing fast if `0` also fails).
- **Browser & paste race:** prints the authorize URL on `stderr`, opens the default browser unless `--no-browser`, and simultaneously awaits either the loopback callback or manual input via `terminal.promptLine(...)`. Cancelling with `SIGINT` aborts both waits and closes the server immediately.
- **Outbound HTTP safety:** every token exchange `fetch` uses `redirect: 'error'` and `AbortSignal.any([signal, AbortSignal.timeout(30_000)])`; `loadCodeAssist` uses `redirect: 'error'` and `5_000 ms` timeout. Never echoes tokens in errors or logs.
- **Clock skew:** computes `expiresAt = new Date(Date.now() + expires_in * 1000 - 60_000).toISOString()` before calling `PUT`.

**Per-provider authorize & exchange contracts:**

| Provider | Authorize URL & exact query params | Loopback redirect URI & paste formats (`--no-browser` / fallback) | Exchange endpoint, body & required response checks |
| --- | --- | --- | --- |
| `anthropic` | `https://claude.ai/oauth/authorize`<br>`code=true`, `client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e`, `response_type=code`, `redirect_uri=http://localhost:<port>/callback`, `scope=org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload`, `code_challenge=<S256>`, `code_challenge_method=S256`, `state=<random 32B base64url>` | `http://localhost:<port>/callback` (`127.0.0.1:53692`, fallback `0`).<br>Paste accepts full redirect URL, `code#state`, `code=...&state=...`, or bare `code` (verifying `state` whenever present). | `POST https://platform.claude.com/v1/oauth/token` (`application/json`): `{ grant_type: "authorization_code", client_id, code, state, redirect_uri, code_verifier }`.<br>Requires `access_token`, `refresh_token`, positive `expires_in`. |
| `openai` | `https://auth.openai.com/api/accounts/authorize`<br>`client_id=dynamic_agent_client`, `agent_name_hint=Sofa`, `ext_agent_host_id=urn:uuid:<randomUUID()>`, `response_type=code`, `redirect_uri=http://127.0.0.1:1455/auth/callback`, `resource=https://api.openai.com/v1`, `scope=openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`, `state=<random 32B base64url>`, `code_challenge=<S256>`, `code_challenge_method=S256`, `nonce=<random 32B base64url>` | `http://127.0.0.1:1455/auth/callback` (`127.0.0.1:1455`, `EADDRINUSE` fail-fast).<br>Callback & paste **must** be the full redirect URL starting with `http://127.0.0.1:1455/auth/callback` (carrying `code`, matching `state`, and dynamically issued `client_id`); rejects `error`, wrong origin/path, or missing `client_id`. | `POST https://auth.openai.com/api/accounts/oauth/token` (`application/x-www-form-urlencoded`): `grant_type=authorization_code`, `client_id=<issued>`, `code`, `code_verifier`, `redirect_uri`, `resource=https://api.openai.com/v1`.<br>Requires non-empty `access_token`, `refresh_token`, **`id_token`**, positive `expires_in`, and `scope` containing **`chatgpt.tokens.use.direct`**. Sends `clientId` and `scopes`. |
| `google` | `https://accounts.google.com/o/oauth2/v2/auth`<br>`client_id=<Antigravity desktop client ID>`, `response_type=code`, `redirect_uri=http://localhost:51121/oauth-callback`, `scope=https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs`, `code_challenge=<S256>`, `code_challenge_method=S256`, `state=<random 32B base64url>`, `access_type=offline`, `prompt=consent` | `http://localhost:51121/oauth-callback` (`127.0.0.1:51121`, `EADDRINUSE` fail-fast).<br>Paste accepts full redirect URL (`http://localhost:51121/oauth-callback?code=...&state=...`, verifying exact origin/path, no `error`, matching `state`) or bare `code` (rejecting strings with whitespace or URL delimiters). | `POST https://oauth2.googleapis.com/token` (`application/x-www-form-urlencoded`): `grant_type=authorization_code`, `client_id`, `client_secret`, `code`, `code_verifier`, `redirect_uri`. Requires `access_token`, `refresh_token`, positive `expires_in`.<br>Then best-effort `POST https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist` (fallback `cloudcode-pa.googleapis.com`, 5 s timeout, `Bearer <access>`, `{"metadata":{"ideType":"ANTIGRAVITY"}}`); if `cloudaicompanionProject` (string or `.id`) is returned, sends `projectSegments: "<projectId>|<projectId>"`. |

### 8. `klabs` Changes (`nat-e/klabs/k8s/components/sofa/`)

- **`secrets/sofa-api.yaml`:** add SOPS-encrypted `token-encryption-key` (`openssl rand -hex 32`) to `Secret/sofa-api` (lives in `Namespace/sofa` only).
- **`deployment_api.yaml`:** add to the `sofa-api` container env (NOT `migrate`):
  ```yaml
  - name: SOFA_TOKEN_ENCRYPTION_KEY
    valueFrom:
      secretKeyRef:
        name: sofa-api
        key: token-encryption-key
        optional: true
  ```
- **`network_policy.yaml`:** no changes required (`CiliumNetworkPolicy/sofa-api` already permits TCP `443` public HTTPS egress, TCP `8081` ingress from `sofa-gateway`, and TCP `8082` ingress from `sofa-workspaces`).

## Key Decisions & Assumed Defaults

**Decisions:**
- **Exactly the 3 verified subscriptions (`anthropic`, `openai`, `google`) & minimal HTTP surface:** `INF-52` verified all three end-to-end. Dropping unverified `openai-codex` and unused `POST /v1/providers/:provider/refresh` removes special-case display lists, extra metadata fields, and redundant endpoints while keeping all 3 providers first-class.
- **Native PKCE OAuth in `apps/cli` over spawning `pi auth login` in an ephemeral dir:** Inspecting Pi `1.11.0`'s `dist/main.js` and `dist/core/model-runtime.js` revealed that `pi auth login` does **not** load Pi extensions (`@cortexkit/pi-antigravity-auth`), so `pi auth login google` prompts for a Gemini API key instead of running Antigravity OAuth. Spawning `pi` would also require `pi` installed on any machine running `sofa`, write plaintext refresh tokens to `/tmp`, and still require custom handling for `google`. Native PKCE in `apps/cli` handles all 3 providers uniformly, keeps refresh tokens 100% in memory, keeps `sofa` self-contained, and is fully unit-testable with fake HTTP servers.
- **`GET /internal/provider-tokens` with deterministic `ETag` + `workspaceId`-keyed `?wait=1` 25 s long-poll:** Reuses the exact `commands.ts` / `sync.ts` long-poll pattern already proven in Sofa, delivering sub-second propagation after `sofa login`, `sofa logout`, and every background refresh without coupling to `WorkspaceSyncCoordinator` or hitting Postgres while unchanged. Returning `503 PROVIDER_TOKENS_NOT_CONFIGURED` when the encryption key is unset mirrors `/internal/git-credential` (`503 GITHUB_NOT_CONFIGURED`) and prevents pods from wiping `auth.json` during staged rollouts.
- **Session advisory lock (`tryWithAdvisoryLock`) + optimistic `revision Uuid` instead of `FOR UPDATE` or integer `version`:** Never holds a Postgres transaction open across a 15-second external OAuth call while preventing cross-process double-refresh, ABA clobbering across `logout` + `login`, and `ETag` collisions between pod polls.
- **Two-segment Google `|<projectId>|<projectId>` in pod `auth.json`:** Verified in `@cortexkit/antigravity-auth-core/dist/project.js` that setting `parts.managedProjectId` short-circuits project discovery with **zero `loadCodeAssist` calls** on workspace pods, while `parts.refreshToken === ""` guarantees zero refresh secrets ever reach pods.

**Assumed defaults:**
- **Refresh schedule & leads:** 5-minute background sweep (`SOFA_PROVIDER_REFRESH_INTERVAL_MS = 300_000`); refresh when `<= 60 min` left for `anthropic` and `<= 20 min` left for `openai` and `google`; upstream timeout `15 s`; transient backoff `30 s -> 5 m`.
- **Grace period on `needsLogin`:** if a refresh fails permanently while the current access token still has time remaining (`expiresAt > now`), pods keep using that access token until `expiresAt` passes (while `sofa inbox` and `ntfy` alert Nathan immediately); once `expiresAt <= now` or on `sofa logout`, it is omitted and stripped from pods immediately.
- **Canonical provider names only:** `sofa login`, `sofa logout`, `sofa providers`, and `sofa inbox` all use the exact canonical IDs (`anthropic`, `openai`, `google`) with no hidden aliases.
- **`SOFA_TOKEN_ENCRYPTION_KEY` is `optional: true` on `Deployment/sofa-api`** for zero-downtime rollout; `klabs` secret population activates it immediately on pod restart.

## Acceptance Criteria (Test Gate)

**Automated checks & Vitest + Postgres 18 tests (`nat-e/sofa`, `pnpm check`, `pnpm test`, `pnpm build`):**
- [ ] **Encryption, startup & listener isolation (`apps/api`):**
  - Round-trips `StoredProviderCredential` with AES-256-GCM; uses unique 12-byte IV per write; rejects wrong IV length (`!== 12`), wrong authTag length (`!== 16`), tampered ciphertext, tampered auth tag, wrong key, or ciphertext swapped to another provider (AAD mismatch).
  - Unset `SOFA_TOKEN_ENCRYPTION_KEY` disables provider tokens cleanly (`503 PROVIDER_TOKENS_NOT_CONFIGURED` on both `/v1/providers*` and `/internal/provider-tokens`).
  - `apps/api/src/main.test.ts`: invalid `SOFA_TOKEN_ENCRYPTION_KEY` fails startup with non-zero exit without echoing the key value; listener isolation returns `404` for `/v1/providers*` on `:8080` and `:8082`, and `404` for `/internal/provider-tokens` on `:8080` and `:8081`.
- [ ] **Validation, status rules & Google two-segment format (`apps/api`):**
  - Invalid `:provider` returns `400 VALIDATION_ERROR` on `PUT /v1/providers/:provider` and `DELETE /v1/providers/:provider`.
  - `GET /v1/providers` derives `'not_configured'`, `'needs_login'`, `'expiring'`, and `'ready'` per the exact rules without decrypting `encryptedBlob`; `PUT` stores `expiresAt` as sent (no double `- 60_000` subtraction) and rejects `expiresAt <= now`.
  - `PUT /v1/providers/google` rejects empty bare refresh tokens (`"|proj"`, `"|proj|proj"`) and `claustrum-tombstone:v1:` with `400 VALIDATION_ERROR`; explicit `projectSegments` takes precedence over embedded segments in `refresh`; single-segment `<id>` normalizes to `"<id>|<id>"` and pods receive `refresh: "|<id>|<id>"`.
- [ ] **Single-refresher lock, ABA safety, resilience & `?wait=1` (`apps/api` + Postgres 18 + fake OAuth HTTP server):**
  - Two concurrent refreshes for the same provider (in-process singleflight and simulated cross-process advisory lock) issue **exactly one** HTTP POST to the provider and atomically persist the rotated `{ access, refresh, expiresAt }`.
  - Refresh adapters verified for all 3 providers: `anthropic` (JSON body, rotated refresh), `openai` (form-urlencoded with `clientId` + `resource`, rotated refresh, `chatgpt.tokens.use.direct` check), and `google` (form-urlencoded with bare refresh token, reuses refresh when omitted, preserves two-segment `projectSegments`).
  - Optimistic `revision Uuid` & ABA guards:
    - A `PUT` arriving during an in-flight refresh is never overwritten when the older refresh returns.
    - `DELETE` (`logout`) + `PUT` (`login`) during an in-flight refresh (ABA) is never overwritten by the stale refresh AND produces a new `ETag` between pod polls.
    - A transient failure finishing after a concurrent `PUT` updates `0` rows, leaves `lastError` clear, and does **not** apply backoff to the new credential.
  - Permanent refusal (`400`/`401` `invalid_grant`) sets `needsLogin = true`, stops further retries, surfaces at rank `0` in `GET /v1/inbox`, and calls `alerter.notify({ kind: 'provider_login', provider })` **exactly once**. Subsequent `PUT` clears `needsLogin`, removes the inbox item, and immediately wakes waiting `?wait=1` pods.
  - Transient errors (network failure, timeout, `429`, `503`) do **not** set `needsLogin`, do **not** alert, preserve existing tokens, and apply exponential backoff.
  - Undecryptable single row (corrupted `encryptedBlob`) logs a redacted error and is skipped without breaking `GET /internal/provider-tokens` or the refresh sweep for healthy providers.
  - `GET /internal/provider-tokens`: rejects `prepare` tokens and `sleeping`/`asleep`/`failed`/`archived` workspaces with `401`; omits any row with `expiresAt <= now`; on `!wait` awaits only `<= 5 min` tokens in parallel (bounded at `8 s`) while triggering 20–60 min proactive refreshes asynchronously; enforces the structural + substring (`>= 8` chars) leak check; `?wait=1` returns `401 UNAUTHORIZED` immediately on `revokeWorkspace(workspaceId)` and `304` + `Connection: close` immediately on `SIGTERM` (`close()`), while `drain(15_000)` awaits in-flight refreshes before `alerter.drain()` and `database.close()`.
- [ ] **Pod delivery & boot ordering (`packages/pod`):**
  - `ProviderTokenFollower` writes `~/.pi/agent/auth.json` atomically (`0600`) via `.tmp` + `renameSync`, preserves non-Sofa entries, deletes logged-out/expired managed providers, leaves `auth.json` untouched on `503`, skips byte-identical writes, wakes immediately on `?wait=1` updates, and stops on `401`.
  - Both `setUpWorkspace()` (`boot.ts` via `bin/boot.ts` passing `socketPath`) and `Job.run()` (`job.ts`) await `ensureProviderTokens(socketPath)` after `bootDotfiles()` and before starting tmux/Pi; omitting `socketPath` skips token sync cleanly (`boot.test.ts` stays untouched); missing/unconfigured providers never block boot.
- [ ] **CLI (`apps/cli`):**
  - `sofa login <provider>` (all 3 providers, fake OAuth server + `127.0.0.1` loopback callback + `--no-browser` manual paste) fails fast when `!terminal.canPrompt`, keeps `stdout` pure JSON on `--json` (all prompts on `stderr` via `Terminal`), fails fast on `EADDRINUSE` for ports `1455` and `51121`, verifies `id_token` + `chatgpt.tokens.use.direct` for `openai`, runs best-effort `loadCodeAssist` for `google`, closes loopback servers cleanly on `SIGINT`/timeout, writes zero credential files to disk, and sends `PUT /v1/providers/<provider>`.
  - `sofa providers [--json]` and `sofa logout <provider> [--json]` format all states cleanly with zero tokens printed.

**`nat-e/klabs` & live end-to-end verification (parent spec Reliability gate):**
- [ ] `klabs` `checks.yml` passes; `SOFA_TOKEN_ENCRYPTION_KEY` is mounted on `sofa-api` only (absent from `migrate`, `sofa-gateway`, and `sofa-workspaces`).
- [ ] `sofa login anthropic`, `sofa login openai`, and `sofa login google` succeed from Nathan's Mac without signing out his local `~/.pi/agent/auth.json`; `sofa providers` shows all three `ready`.
- [ ] A live workspace pod (and a scheduled `job` pod) answers across Claude, OpenAI, and Gemini with zero refresh tokens in `~/.pi/agent/auth.json` (`google` has `"|<id>|<id>"` and makes zero `loadCodeAssist` calls), and keeps answering across a proactive token refresh (> 1 h for OpenAI/Gemini) with zero Pi restart.
- [ ] Simulating a refused refresh sends one `ntfy` alert, shows the provider at rank `0` in `sofa inbox`, and running `sofa login <provider>` repairs a running workspace within seconds without restarting Pi.

**High-risk areas (human diff check required):** `provider-crypto.ts` (AES-256-GCM key parsing, fresh 12-byte IV + 16-byte tag enforcement, provider AAD, zero key logging), `provider-tokens.ts` (advisory lock without open DB transaction, optimistic `revision Uuid` commit on success/refusal/transient error, permanent vs transient classification, structural + substring leak check on `/internal/provider-tokens`, `redirect: 'error'`, shutdown await `drain(15_000)` -> `alerter.drain()` -> `database.close()`), `oauth-login.ts` (zero plaintext token files on Mac, `127.0.0.1`-only loopback, PKCE state verification, `EADDRINUSE` + `closeAllConnections()`), and `klabs` `SopsSecret/sofa-api` placement (`Namespace/sofa` only).
