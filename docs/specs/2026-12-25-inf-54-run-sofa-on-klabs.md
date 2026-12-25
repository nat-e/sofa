# Run Sofa on klabs and reach it from the Mac

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-54](https://linear.app/kotor/issue/INF-54/run-sofa-on-klabs-and-reach-it-from-the-mac)

## Goal & Outcome

Stand up the `nat-e/sofa` monorepo, deploy Sofa's control plane and Tailscale gateway to `klabs` through Argo CD like every other app, and verify that `sofa status` on the Mac reaches the control plane privately over Tailscale. Nothing private is exposed to the internet or to other workloads in the cluster.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - pnpm (`11.12.0`) + Turborepo (`2.11.17`) monorepo with `mise.toml` (Node `26.15`, pnpm `11`, Bun `1.4`/`1.5`), TypeScript `7.1.2`, Hono `5.0.5` + `@hono/node-server` `2.2.0`, Prisma `8.0.1` (`@prisma/orm-postgres`), Zod `4.6.7`, Vitest `5.1.2`, and Biome `2.6.12`.
  - `packages/contract`: shared Zod 4 schemas (`StatusResponse`, `HealthResponse`, `ErrorEnvelope`) and CLI version header/minimum-version constants.
  - `apps/api`: Node 26 control plane binding three separate HTTP listeners (`public:8080`, `private:8081`, `internal:8082`), CLI min-version middleware on `/v1/*`, `GET /v1/status`, `/healthz`, `/readyz`, Prisma 8 `Settings` table + migration pipeline, resilient DB pooling, structured JSON logs, graceful `SIGTERM`/`SIGINT` shutdown across all 3 servers and pool, and multi-stage `Dockerfile`.
  - `apps/cli`: `sofa` binary compiled via `bun build --compile`, reading `SOFA_API_URL` or `${XDG_CONFIG_HOME:-~/.config}/sofa/config.json`, implementing `sofa status [--json]`, `--version`, and `--help`.
  - `.github/workflows/ci.yml`: Biome check, TypeScript typecheck, Vitest unit + Postgres 18 integration tests (the Postgres of `compose.yaml`, as in development), CLI compile check, `--read-only` UID `1000` container smoke test against Postgres 18 (both `migrate` and `sofa-api`), and GHCR publish of `ghcr.io/nat-e/sofa-api` on `main`.
- **In scope (`nat-e/klabs`):**
  - `sofa` role and database in `k8s/components/kflix-postgres/{databases.yaml,secrets/postgres-roles.yaml}`.
  - `k8s/apps/sofa.yaml` and `k8s/components/sofa/`: `Namespace/sofa` (`restricted` PodSecurity, `sync-wave: "-2"`), `Deployment/sofa-api` + 3 `ClusterIP` Services, `Deployment/sofa-gateway` (`docker.io/tailscale/tailscale:v1.106.6` in userspace mode with `TS_SERVE_CONFIG` and a `local-path` state PVC), separate `SopsSecret`s per workload, strict `CiliumNetworkPolicy` on both pods, and `kflix-placement`.
  - Promote `k8s/components/kflix-camera-proxy/tailnet-policy.json` to shared `k8s/tailnet-policy.json` (updating `kflix-frigate/README.md`) to add `tag:sofa-gateway` `grants` and policy `tests`.
- **Out of scope:**
  - `packages/pod`, `images/workspace`, `sofa-workspaces` namespace, and control-plane Kubernetes RBAC (INF-57).
  - Projects CRUD and YAML editing (INF-56), gateway `sshd`/`mosh-server` sidecar and `agent-tmux` / offline cache (INF-58), provider token logins (INF-59).
  - Public routes (`sofa.k-labs.io` Cloudflare Tunnel webhook, `*.<preview-domain>` previews, `HTTPRoute`s) (Phases 2 & 4).

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph mac [Mac]
    CLI["sofa CLI\n(Bun compiled binary)"]
  end

  subgraph net [Internet]
    PUB["Public internet\n(blocked)"]
  end

  subgraph klabs ["klabs — klabs-kflix-2770800"]
    subgraph ns_sofa ["Namespace: sofa (restricted PSS)"]
      GW["sofa-gateway\ntailscale/tailscale (userspace)\nTS_SERVE_CONFIG :443"]
      SVC_PRIV["svc/sofa-api-private :8081"]
      SVC_INT["svc/sofa-api-internal :8082\n(no ingress yet)"]
      SVC_PUB["svc/sofa-api-public :8080\n(no ingress yet)"]
      API["sofa-api (Node 26, Hono 5)\ninitContainer: prisma db migrate"]
    end
    subgraph ns_kflix ["Namespace: kflix"]
      PG[("postgres-rw.kflix:5432\ndb: sofa")]
    end
  end

  CLI -->|"Tailscale HTTPS\nhttps://sofa.tail449fb8.ts.net"| GW
  GW -->|"HTTP (Cilium allowed)"| SVC_PRIV --> API
  SVC_INT -.-> API
  SVC_PUB -.-> API
  API -->|"TCP 5432 (Cilium allowed)"| PG
  PUB -.-x|"No Tunnel / Gateway / Service"| GW
  PUB -.-x|"Default-deny ingress"| SVC_PUB
```

| Module / Path | Owns | Must not |
| --- | --- | --- |
| `sofa/packages/contract` | Zod 4 API schemas, version header name, `MIN_CLI_VERSION` | Import Node/HTTP/Prisma code |
| `sofa/apps/api` | Three HTTP listeners, `/v1/status`, `/healthz`, `/readyz`, CLI version gate, Prisma 8 schema & migrations | Expose `/v1/*` on `public` or `internal`; hold K8s RBAC yet |
| `sofa/apps/cli` | Config loading, HTTP client, `sofa status` formatting & exit codes | Embed server internals or bypass `packages/contract` |
| `klabs/k8s/components/sofa` | `sofa` namespace, `sofa-api`, `sofa-gateway`, Services, SOPS secrets, `CiliumNetworkPolicy` | Expose any public route; grant `sofa-gateway` cluster RBAC, TUN, or DB creds |
| `klabs/k8s/components/kflix-postgres` | `DatabaseRole/sofa`, `Database/sofa`, `postgres-sofa` CNPG Secret | Share credentials with other apps |
| `klabs/k8s/tailnet-policy.json` | Single Git-tracked Tailscale policy (`grants` + `tests`) for all klabs Tailscale nodes | Drift from admin console |

**Dependency direction:** `apps/api` and `apps/cli` both depend on `packages/contract`; neither depends on the other.

**Future INF-58 compatibility:** `sofa-gateway` runs `tailscale/tailscale` with `TS_USERSPACE=true` (no `CAP_NET_ADMIN`, no `/dev/net/tun`). Tailscale's userspace netstack forwards inbound Tailscale TCP and UDP packets to `127.0.0.1:<port>` inside the pod network namespace. In INF-58, `sshd` + `mosh-server` join this **same pod** as a second container with zero rewrite of the Tailscale container or `TS_SERVE_CONFIG`.

## Data Model & Interfaces

### 1. Prisma 8 Contract (`apps/api/src/prisma/contract.prisma` & `prisma.config.ts`)

Prisma 8 (`8.0.1`) is contract-first (`@prisma/orm-postgres` + peer platform packages `@prisma/orm-{framework,family-sql,target-postgres,toolchain}` at `~8.0.1`, `prisma` `8.0.1` in `dependencies` so `migrate` initContainer has the CLI, `pg` `^8.23.1`, `temporal-polyfill` `^1.0.8`; no `@prisma/client`, no `@prisma/adapter-pg`, no Rust engine).

```prisma
// use prisma-8

capabilities {
  +postgres18
  +postgresDriver
}

model Settings {
  id                 Int                @id @default(1)
  paused             Boolean            @default(false)
  maxLargeWorkspaces Int                @default(4)
  updatedAt          temporal.UpdatedAt

  @@check(expression: sql`id = 1`, name: "settings_single_row")
}
```

- **Shared connection helper (`apps/api/src/db-url.ts`):** Used by both `prisma.config.ts` and runtime `pg.Pool`. Uses `DATABASE_URL` when set (local dev & CI), otherwise constructs `postgres://<enc(PGUSER)>:<enc(PGPASSWORD)>@<PGHOST>:<PGPORT>/<enc(PGDATABASE)>` via `encodeURIComponent` so special characters in passwords never break URL parsing.
- **Workflow:** `prisma contract emit` generates committed `contract.json` and `contract.d.ts`; `prisma migration plan --name init_settings` writes reviewable SQL under `migrations/app/` (including the `CHECK (id = 1)` that `@@check` declares on `Settings`); production startup runs `prisma db migrate --no-advance-ref` inside the `migrate` initContainer. The final Docker image keeps `prisma`, `prisma.config.ts`, `src/prisma/contract.{json,d.ts}`, and `migrations/` (`app/` and the `snapshots/` it imports).
- **Single-row invariant & DB resilience:**
  - `getOrCreateSettings()` reads the row and, only when it is missing, creates it with Prisma 8's atomic upsert (`INSERT … ON CONFLICT`), so concurrent first requests never race and later ones don't write.
  - `pg.Pool` registers `pool.on("error", ...)` so single-instance Postgres restarts never crash Node with an unhandled error event, and sets bounded `connectionTimeoutMillis` (3s) `statement_timeout` (5s) and client-side `query_timeout` (6s, for when Postgres is too stuck to apply its own). A connection that reaches `query_timeout` is dropped, and both timeouts answer `503 DATABASE_UNAVAILABLE`.

### 2. HTTP & Shared Contract (`packages/contract`)

Constants:
- `API_VERSION_HEADER = "x-sofa-cli-version"`
- `MIN_CLI_VERSION = "0.1.0"`

Schemas (all JSON, UTF-8; clients ignore unknown fields per parent spec):

```ts
export const HealthResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    database: z.literal("ok").optional(),
  }),
  z.object({
    ok: z.literal(false),
    database: z.literal("error"),
  }),
]);

export const StatusResponseSchema = z.object({
  version: z.string(),
  minCliVersion: z.string(),
  database: z.literal("ok"),
  paused: z.boolean(),
  maxLargeWorkspaces: z.number().int().positive(),
});

export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    minVersion: z.string().optional(),
  }),
});
```

- `StatusResponse.version`: read from `SOFA_VERSION` env var (baked into Docker image from git SHA/package version, defaulting to `"dev"` locally).
- `ErrorEnvelopeSchema.error.code` is `z.string()` so older CLIs accept new error codes added in INF-56+ without bumping `MIN_CLI_VERSION`; `apps/api` defines its own narrower server-side `ApiErrorCode` union (`CLI_UPGRADE_REQUIRED`, `NOT_FOUND`, `DATABASE_UNAVAILABLE`, `INTERNAL_ERROR`).

Listeners bound by `apps/api` (one Node 26 process via three `@hono/node-server` `serve()` calls on `0.0.0.0`, all cleanly closed along with `pg.Pool` on `SIGTERM`/`SIGINT`):

| Listener | Default Port | Env Var | Routes in INF-54 |
| --- | --- | --- | --- |
| **Private** | `8081` | `PRIVATE_PORT` | `GET /healthz` (200 `{ ok: true }`), `GET /readyz` (`SELECT 1` -> 200 `{ ok: true, database: "ok" }` / 503 `{ ok: false, database: "error" }`), `GET /v1/status` (behind CLI version middleware) |
| **Internal** | `8082` | `INTERNAL_PORT` | Catch-all `404` `ErrorEnvelope` (ready for INF-57 `/internal/*`) |
| **Public** | `8080` | `PUBLIC_PORT` | Catch-all `404` `ErrorEnvelope` (ready for Phase 2/4 previews & webhooks) |

**CLI minimum-version middleware** (mounted on `/v1/*` only, not `/healthz` or `/readyz`): validates `x-sofa-cli-version` strictly against `/^\d+\.\d+\.\d+$/` (rejecting missing, malformed, or prerelease strings) and compares `[major, minor, patch]` numerically against `MIN_CLI_VERSION`. Missing, malformed, or older returns `426 Upgrade Required` with `{ error: { code: "CLI_UPGRADE_REQUIRED", message: "sofa CLI >= 0.1.0 required", minVersion: "0.1.0" } }`.

```mermaid
sequenceDiagram
  participant CLI as sofa CLI (Mac)
  participant GW as sofa-gateway (Tailscale)
  participant API as sofa-api (:8081)
  participant PG as kflix Postgres

  CLI->>GW: GET https://sofa.tail449fb8.ts.net/v1/status<br/>x-sofa-cli-version: 0.1.0
  GW->>API: GET http://sofa-api-private.sofa.svc.cluster.local:8081/v1/status
  alt CLI version missing, malformed, or < minCliVersion
    API-->>GW: 426 Upgrade Required (ErrorEnvelope)
    GW-->>CLI: 426 -> print upgrade message, exit 1
  else Version valid
    API->>PG: Atomic getOrCreateSettings (id = 1)
    alt Postgres reachable
      PG-->>API: { paused, maxLargeWorkspaces }
      API-->>GW: 200 OK (StatusResponse)
      GW-->>CLI: 200 -> print status (or --json), exit 0
    else Postgres unreachable
      API-->>GW: 503 Service Unavailable (DATABASE_UNAVAILABLE)
      GW-->>CLI: 503 -> print error, exit 1
    end
  end
```

### 3. CLI Interface (`apps/cli`)

- Compiled with `bun build --compile --define SOFA_CLI_VERSION='"0.1.0"'` to a standalone binary (`sofa`), installed locally on Mac at `~/.local/bin/sofa`.
- **Config precedence:** `SOFA_API_URL` environment variable > `${XDG_CONFIG_HOME:-~/.config}/sofa/config.json` (`{ "apiUrl": "https://sofa.tail449fb8.ts.net" }`). Validates `http:` or `https:` scheme, strips trailing slashes, and rejects missing/invalid config with a one-line setup hint and exit code `1`.
- **Commands:**
  - `sofa status [--json]`: `GET <apiUrl>/v1/status` with `x-sofa-cli-version`, 5s request timeout. Validates response with `StatusResponseSchema` (strict on required fields, strips/tolerates unknown future fields). Prints concise key-value status (or JSON with `--json`). On connection error, prints a clear hint to check Tailscale connectivity and exits `1`.
  - `sofa --version` / `-V`, `sofa --help` / `-h`.

### 4. `klabs` Manifests (`k8s/components/sofa/`, `k8s/components/kflix-postgres/`, `k8s/tailnet-policy.json`)

| Resource | Specification |
| --- | --- |
| `Namespace/sofa` | `argocd.argoproj.io/sync-wave: "-2"`; `argocd.argoproj.io/sync-options: Prune=false,Delete=false`; `pod-security.kubernetes.io/enforce: restricted`. |
| `DatabaseRole` & `Database` (`kflix-postgres/databases.yaml`) | Role `sofa` (`login: true`, `passwordSecret: postgres-sofa` in `kflix-postgres/secrets/postgres-roles.yaml` with `type: kubernetes.io/basic-auth` and `labels: { cnpg.io/reload: "true" }`), Database `sofa` owned by `sofa`. |
| `SopsSecret`s (`sofa/secrets/`) | Separate files for least privilege, each with `argocd.argoproj.io/sync-wave: "-1"`: `sofa-api.yaml` (`Secret/sofa-api`: `username`, `password`), `sofa-gateway.yaml` (`Secret/sofa-gateway`: `ts-oauth-secret`), and `ghcr-pull.yaml` (`Secret/ghcr-pull`, `type: kubernetes.io/dockerconfigjson`, read-only `packages:read` token for private `ghcr.io/nat-e/sofa-api`). |
| `Deployment/sofa-api` | `replicas: 1`, `strategy: Recreate`, `automountServiceAccountToken: false`, `imagePullSecrets: [{ name: ghcr-pull }]`, `kflix-placement` (default priority `0`), UID/GID `1000`, `readOnlyRootFilesystem: true`, `capabilities.drop: [ALL]`, `/tmp` `emptyDir`, `HOME=/tmp`. `initContainer` `migrate` uses the same image, `restricted` securityContext, `HOME=/tmp`, `/tmp` `emptyDir`, and `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD` env vars to run `prisma db migrate --no-advance-ref`. Main container exposes `public:8080`, `private:8081`, `internal:8082`; `startupProbe`/`readinessProbe` on `/readyz:8081`, `livenessProbe` on `/healthz:8081`. `requests: 100m / 256Mi`, `limits: 512Mi`. |
| `Service`s | `ClusterIP` `sofa-api-private` (`8081`), `sofa-api-internal` (`8082`), `sofa-api-public` (`8080`). |
| `PVC/sofa-gateway-state` | `100Mi`, `storageClassName: local-path`, `ReadWriteOnce`, `argocd.argoproj.io/sync-options: Prune=false,Delete=false`. |
| `ConfigMap/sofa-gateway-serve` | Mounted as directory `/etc/tailscale` (not `subPath`, so `containerboot` watches updates). Contains `serve.json` below. |
| `Deployment/sofa-gateway` | `replicas: 1`, `strategy: Recreate`, `automountServiceAccountToken: false`, `kflix-placement` (default priority `0`), `docker.io/tailscale/tailscale:v1.106.6@sha256:<digest>`. Pod `fsGroup: 1000`, UID/GID `1000`, `readOnlyRootFilesystem: true`, `capabilities.drop: [ALL]`, `emptyDir`s at `/tmp` and `/var/run`. Env (in exact order): `TS_OAUTH_SECRET` (`secretKeyRef` to `sofa-gateway`), `TS_AUTHKEY=$(TS_OAUTH_SECRET)?ephemeral=false&preauthorized=true`, `HOME=/tmp`, `TS_USERSPACE=true`, `TS_KUBE_SECRET=""`, `TS_STATE_DIR=/var/lib/tailscale`, `TS_SERVE_CONFIG=/etc/tailscale/serve.json`, `TS_HOSTNAME=sofa`, `TS_AUTH_ONCE=true`, `TS_ACCEPT_DNS=false`, `TS_EXTRA_ARGS=--advertise-tags=tag:sofa-gateway`, `TS_ENABLE_HEALTH_CHECK=true`, `TS_LOCAL_ADDR_PORT=0.0.0.0:9002`. Probes (matching `kflix-camera-proxy`): `readinessProbe` `/healthz:9002`; `livenessProbe` `/healthz:9002` (`periodSeconds: 30`, `failureThreshold: 5`). `requests: 50m / 64Mi`, `limits: 256Mi`. |
| `CiliumNetworkPolicy` `sofa-api` | **Ingress:** only `k8s:io.kubernetes.pod.namespace: sofa` + `app.kubernetes.io/name: sofa-gateway` -> TCP `8081`. Ports `8080` & `8082` deny all. **Egress:** only `k8s:io.kubernetes.pod.namespace: kube-system` + `k8s-app: kube-dns` (UDP/TCP `53`) and `k8s:io.kubernetes.pod.namespace: kflix` + `cnpg.io/cluster: postgres` (TCP `5432`). |
| `CiliumNetworkPolicy` `sofa-gateway` | **Ingress:** `[{}]` (deny all cluster & internet ingress). **Egress:** only `k8s:io.kubernetes.pod.namespace: sofa` + `app.kubernetes.io/name: sofa-api` (TCP `8081`), `k8s:io.kubernetes.pod.namespace: kube-system` + `k8s-app: kube-dns` (UDP/TCP `53`), and public internet via `toCIDRSet` (`0.0.0.0/0` except `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`; `::/0` except `fc00::/7`, `fe80::/10`) on TCP `443` and UDP `1-65535` (Tailscale control/DERP/WireGuard/ACME). |
| `k8s/tailnet-policy.json` | Promoted from `k8s/components/kflix-camera-proxy/tailnet-policy.json` (updating `kflix-frigate/README.md`). Adds `tag:sofa-gateway` to `tagOwners`, adds `grants` allowing `autogroup:member` (or admin devices) -> `tag:sofa-gateway` on `tcp:443`, and adds policy `tests` verifying `tag:sofa-gateway` cannot reach `tag:litter-camera`, `tag:frigate-camera`, or user devices. |

`serve.json` in `ConfigMap/sofa-gateway-serve`:

```json
{
  "TCP": { "443": { "HTTPS": true } },
  "Web": {
    "${TS_CERT_DOMAIN}:443": {
      "Handlers": {
        "/": { "Proxy": "http://sofa-api-private.sofa.svc.cluster.local:8081" }
      }
    }
  }
}
```

### 5. One-Time User & External Prerequisites (for `klabs` deploy PR)

1. **Tailscale:** enable MagicDNS and HTTPS Certificates in Tailscale admin; apply `klabs/k8s/tailnet-policy.json`; create an OAuth client with `auth_keys` write scope restricted to `tag:sofa-gateway`.
2. **SOPS secrets in `klabs`:** generate a URL-safe alphanumeric password for `sofa` in `postgres-roles.yaml` and `sofa/secrets/sofa-api.yaml`; encrypt the Tailscale OAuth secret into `sofa/secrets/sofa-gateway.yaml`; encrypt a read-only GitHub `packages:read` PAT into `sofa/secrets/ghcr-pull.yaml` (or drop `ghcr-pull` if the user chooses to make `ghcr.io/nat-e/sofa-api` public).
3. **Mac CLI config:** create `~/.config/sofa/config.json` with `{ "apiUrl": "https://sofa.tail449fb8.ts.net" }`.

## Key Decisions & Assumed Defaults

**Decisions:**
- **`tailscale/tailscale` (`TS_USERSPACE=true` + `TS_SERVE_CONFIG`) over custom proxy or Tailscale K8s Operator:** Zero custom gateway image or code in INF-54, automatic Tailscale HTTPS certs, zero cluster RBAC (`TS_KUBE_SECRET=""`), and INF-58 adds `sshd` + `mosh-server` to the same pod without touching Tailscale.
- **Place `sofa-api` and `sofa-gateway` on `klabs-kflix-2770800` over CX33:** CX33 has only 8 GiB RAM and no `local-path` StorageClass. `kflix` has ~41 GiB free RAM (after INF-55), provides `local-path` for `sofa-gateway-state`, keeps Postgres traffic node-local, and avoids a cross-node hop to workspace pods in INF-58.
- **Keep `ghcr.io/nat-e/sofa-api` private (`imagePullSecrets: [ghcr-pull]`):** `nat-e/sofa` is a private repo, so keeping its control-plane image private avoids exposing proprietary API code/schema publicly (trivial to drop `imagePullSecrets` later if made public). Exclude `ghcr.io/nat-e/sofa-api` in `klabs/renovate.json` since Renovate has no GHCR pull token.
- **Tailscale OAuth client secret (`?ephemeral=false&preauthorized=true`) + `TS_STATE_DIR` PVC + `TS_AUTH_ONCE=true` over a 90-day auth key or `TS_KUBE_SECRET`:** OAuth secrets never expire, `TS_STATE_DIR` keeps node identity and TLS certs across restarts, and `TS_KUBE_SECRET=""` enforces the zero-cluster-rights rule.
- **Prisma 8 contract-first ORM (`@prisma/orm-postgres` `8.0.1`) over Prisma 7:** Matches parent spec and current stable npm release; eliminates Rust query engine binary and driver adapter boilerplate.
- **`Settings` table in INF-54:** Smallest real Phase 1 table from the parent spec; proves Prisma 8 schema emission, migration planning, `initContainer` deploy (`--no-advance-ref`), and live query end-to-end without pulling in INF-56 Projects CRUD.
- **Separate `SopsSecret` per pod (`sofa-api` vs `sofa-gateway`):** Enforces least privilege so the gateway never sees Postgres credentials and the API never sees the Tailscale OAuth secret.

**Assumed defaults:**
- **`sofa-api` ports:** `8080` (public), `8081` (private), `8082` (internal), configurable via `PUBLIC_PORT`, `PRIVATE_PORT`, `INTERNAL_PORT`.
- **Migrations run in an `initContainer` (`migrate`)** using the same `ghcr.io/nat-e/sofa-api` image rather than inside the Node HTTP process, keeping the main container strictly read-only and failing fast on DB issues.
- **`sofa-api` image tags:** `main` CI publishes `ghcr.io/nat-e/sofa-api:sha-<short>` and `:main`; `klabs` pins `sha-<short>@sha256:<digest>`.

## Acceptance Criteria (Test Gate)

**`nat-e/sofa` CI & local checks:**
- [ ] `pnpm check` (Biome lint/format + TS 7 `tsc --noEmit`) and `pnpm test` (Vitest unit tests + Postgres 18 integration tests covering `GET /v1/status`, `/healthz`, `/readyz`, `426` on missing/malformed/outdated `x-sofa-cli-version`, `404` on `public`/`internal` listeners, concurrent `getOrCreateSettings()`, DB-down returning `503` on `/readyz` & `/v1/status` while `/healthz` stays `200` with no process crash, and CLI tolerance of extra unknown JSON fields) pass cleanly.
- [ ] `pnpm --filter @sofa/cli build` produces a standalone `sofa` binary via `bun build --compile`; `SOFA_API_URL=http://localhost:8081 sofa status` and `sofa status --json` succeed against a local API and exit non-zero with a clear message when unreachable or receiving `426`.
- [ ] CI builds `ghcr.io/nat-e/sofa-api`, runs the Postgres 18 container smoke test with `--read-only --tmpfs /tmp --user 1000:1000` for both `migrate` (`prisma db migrate --no-advance-ref`) and `sofa-api` (`/readyz` + `/v1/status`), and publishes to GHCR on `main`.

**`nat-e/klabs` CI & live deployment:**
- [ ] `klabs` `checks.yml` passes (`kustomize build`, `check-secrets.sh`, `check-comments.sh`), and `k8s/tailnet-policy.json` passes Tailscale policy validation/tests.
- [ ] Argo CD syncs `kflix-postgres` (`DatabaseRole/sofa` and `Database/sofa` Ready) and `sofa` (`sofa-api` and `sofa-gateway` Ready under `restricted` PodSecurity, zero restarts, `migrate` initContainer exited `0`).
- [ ] **Mac reachability:** running `sofa status` on the Mac reaches `https://sofa.tail449fb8.ts.net/v1/status` over Tailscale with valid HTTPS, returning `database: "ok"`, `paused: false`, and `maxLargeWorkspaces: 4`.
- [ ] **Network isolation (negative checks; throwaway pod creation/deletion requires user approval per `klabs/AGENTS.md`):**
  - Nothing in `klabs` exposes `sofa` via Cloudflare Tunnel, `gateway/internal`, or `gateway/kflix` (no `HTTPRoute`, no public DNS record).
  - From a throwaway pod in another namespace, TCP connections to `sofa-api-private.sofa:8081`, `sofa-api-internal.sofa:8082`, and `sofa-api-public.sofa:8080` time out / are dropped by Cilium.
  - From inside `sofa-gateway`, TCP connections to `postgres-rw.kflix:5432`, `169.254.169.254:80`, `10.48.0.100:443`, and the Kubernetes API fail, and `/var/run/secrets/kubernetes.io` is absent.
  - Restarting `sofa-gateway` preserves its Tailscale node identity (`sofa.tail449fb8.ts.net`) without creating a duplicate device in Tailscale.

**High-risk areas (human diff check required):** `CiliumNetworkPolicy` rules (`k8s/components/sofa/network_policy.yaml`), `kflix-postgres/databases.yaml` + SOPS secrets (shared production Postgres cluster), and `k8s/tailnet-policy.json`.
