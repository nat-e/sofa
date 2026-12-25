# Describe a project in Sofa

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-56](https://linear.app/kotor/issue/INF-56/describe-a-project-in-sofa)

## Goal & Outcome

Let the user create, inspect, edit, and export Sofa project definitions from the `sofa` CLI and store them in normalized Postgres tables via the control plane. A project declares its repos, services, commands, previews, tools, and Kubernetes secret name without hardcoding anything project-specific in Sofa—including life projects with no repos, services, or previews.

## Scope & Non-Goals

- **In scope (`nat-e/sofa`):**
  - **Prisma 8 schema & migration (`apps/api`):** normalized `Project`, `Repo`, `Service`, `ServiceVariable`, `ServiceMount`, and `Preview` tables (no JSON columns), domain enums (`ProjectSize`, `RepoAccess`), `@@check` constraints declared in `contract.prisma`, unique constraints, and `onDelete: Cascade` foreign keys.
  - **Shared contract & YAML codec (`packages/contract`):** Zod 4 schemas for project config input, API responses, and field-level `error.details`; strict YAML 1.2 parse/format helpers using `yaml` (`2.9.1`) and starter template generation.
  - **Private API (`apps/api`):** `GET /v1/projects`, `POST /v1/projects`, `GET /v1/projects/:name`, and `PUT /v1/projects/:name` on the private listener (`:8081`, behind the CLI minimum-version gate), with atomic single-transaction Postgres writes.
  - **CLI (`apps/cli`):** `sofa projects [--json]`, `sofa project new [name] [--file <path>]`, `sofa project edit <name> [--file <path>]`, and `sofa project export <name>`, with editor retry on validation or API error so edits are never lost.
  - **Tests:** unit tests for validation rules, YAML round-trip, and CLI editor/error handling; Postgres 18 integration tests for CRUD, atomic rollback after child deletion, duplicate conflicts, `CHECK` constraints, and cascade deletes.
- **Out of scope:**
  - Starting workspaces, pods, or services from a project (INF-57).
  - `DELETE /v1/projects/:name` and `sofa project rm` (deferred to INF-57 once workspace lifecycle and `onDelete: Restrict` rules exist).
  - Project renaming via `PUT` (deferred; project `name` is immutable after creation so `PUT` stays idempotent and paths/volumes stay stable).
  - Optimistic concurrency (`ETag`/`If-Match`): omitted in INF-56 because Sofa is single-user and agents can never edit projects (`docs/spec.md`).
  - Triggering `POST /v1/projects/:name/prepare` or prepared copies (Phase 2).
  - Verifying that `secretName` exists in Kubernetes or reaching Metorial URLs (INF-57 / Phase 3).
  - `klabs` manifest changes (INF-54's `migrate` initContainer and Tailscale proxy already cover new migrations and `/v1/projects*` routes).

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph cli ["apps/cli (sofa binary)"]
    CMD["sofa projects\nsofa project {new,edit,export}"]
    ED["Editor loop\n($VISUAL / $EDITOR / vi)"]
  end

  subgraph contract ["packages/contract"]
    ZOD["Zod 4 schemas\n(ProjectConfig, Project,\nProjectSummary, ErrorEnvelope)"]
    YAML["YAML codec\n(parse, format, template)\nvia yaml 2.9.1"]
  end

  subgraph api ["apps/api (private :8081)"]
    RT["/v1/projects routes\n(behind CLI version gate)"]
    REPO["Project store\n(atomic Prisma 8 tx)"]
  end

  PG[("Postgres 18\n6 normalized tables")]

  CMD --> ED
  CMD --> YAML
  CMD --> ZOD
  CMD -->|"HTTPS via sofa-gateway\nJSON"| RT
  RT --> ZOD
  RT --> REPO
  REPO --> PG
```

| Module | Owns | Must not |
| --- | --- | --- |
| `packages/contract` | Project Zod 4 schemas, validation rules, YAML 1.2 parse/format, starter template, `ErrorEnvelope.error.details` | Import Node filesystem/process APIs, Hono, or Prisma |
| `apps/api` (`projects` route + store) | `/v1/projects` HTTP handlers, malformed JSON -> `400`, atomic create/replace in Postgres, Postgres error mapping (`23505` -> `409`) | Parse YAML; expose project routes on `public` or `internal` listeners; know project-specific semantics |
| `apps/cli` (`projects` commands) | Table/JSON formatting, `--file`/stdin I/O, temp-file `$VISUAL`/`$EDITOR` retry loop, HTTP calls | Duplicate validation rules outside `packages/contract`; access Postgres |

**Dependency direction:** `apps/api` and `apps/cli` both depend on `packages/contract`. Validation rules and YAML serialization live once in `packages/contract`, keeping the API strictly JSON and avoiding duplicated constraints.

## Data Model & Interfaces

### 1. Prisma 8 Contract (`apps/api/src/prisma/contract.prisma`)

```mermaid
erDiagram
  Project ||--o{ Repo : has
  Project ||--o{ Service : needs
  Project ||--o{ Preview : exposes
  Service ||--o{ ServiceVariable : has
  Service ||--o{ ServiceMount : has

  Project {
    uuid id PK
    string name UK
    ProjectSize size
    string setupCommand "nullable"
    string devCommand "nullable"
    string instructions "nullable"
    string secretName "nullable"
    string readToolsUrl "nullable"
    string writeToolsUrl "nullable"
    int maxWorkspaces "nullable"
    datetime preparedAt "nullable"
    string prepareError "nullable"
    boolean paused
    datetime createdAt
    datetime updatedAt
  }
  Repo {
    uuid id PK
    uuid projectId FK
    string name
    string url
    string defaultBranch
    RepoAccess access
    int position "0-based; 0 is start folder"
  }
  Service {
    uuid id PK
    uuid projectId FK
    string name
    string image
  }
  ServiceVariable {
    uuid id PK
    uuid serviceId FK
    string name
    string value
  }
  ServiceMount {
    uuid id PK
    uuid serviceId FK
    string path
    string folder
  }
  Preview {
    uuid id PK
    uuid projectId FK
    string name
    int port
  }
```

Added to `apps/api/src/prisma/contract.prisma` (extending INF-54's `Settings` model; domain `enum`s emit Postgres `CHECK` constraints, and all `CHECK` invariants are declared via `@@check` so `prisma migration plan` generates them and `prisma db verify` stays drift-free):

```prisma
enum ProjectSize {
  @@type("pg/text@1")
  small
  large
}

enum RepoAccess {
  @@type("pg/text@1")
  read
  branches
  direct
}

model Project {
  id            Uuid               @id @onCreate(uuid(7))
  name          String             @unique
  size          ProjectSize        @default(small)
  setupCommand  String?
  devCommand    String?
  instructions  String?
  secretName    String?
  readToolsUrl  String?
  writeToolsUrl String?
  maxWorkspaces Int?
  preparedAt    DateTime?
  prepareError  String?
  paused        Boolean            @default(false)
  createdAt     temporal.CreatedAt
  updatedAt     temporal.UpdatedAt

  repos    Repo[]
  services Service[]
  previews Preview[]

  @@check(expression: sql`"maxWorkspaces" IS NULL OR "maxWorkspaces" >= 1`, name: "project_max_workspaces_positive")
}

model Repo {
  id            Uuid       @id @onCreate(uuid(7))
  projectId     Uuid
  project       Project    @relation(fields: [projectId], references: [id], onDelete: Cascade)
  name          String
  url           String
  defaultBranch String     @default("main")
  access        RepoAccess @default(branches)
  position      Int

  @@unique([projectId, name])
  @@unique([projectId, position])
  @@index([projectId])
  @@check(expression: sql`position >= 0`, name: "repo_position_non_negative")
}

model Service {
  id        Uuid              @id @onCreate(uuid(7))
  projectId Uuid
  project   Project           @relation(fields: [projectId], references: [id], onDelete: Cascade)
  name      String
  image     String
  variables ServiceVariable[]
  mounts    ServiceMount[]

  @@unique([projectId, name])
  @@index([projectId])
}

model ServiceVariable {
  id        Uuid    @id @onCreate(uuid(7))
  serviceId Uuid
  service   Service @relation(fields: [serviceId], references: [id], onDelete: Cascade)
  name      String
  value     String

  @@unique([serviceId, name])
  @@index([serviceId])
}

model ServiceMount {
  id        Uuid    @id @onCreate(uuid(7))
  serviceId Uuid
  service   Service @relation(fields: [serviceId], references: [id], onDelete: Cascade)
  path      String
  folder    String

  @@unique([serviceId, path])
  @@index([serviceId])
}

model Preview {
  id        Uuid    @id @onCreate(uuid(7))
  projectId Uuid
  project   Project @relation(fields: [projectId], references: [id], onDelete: Cascade)
  name      String
  port      Int

  @@unique([projectId, name])
  @@unique([projectId, port])
  @@index([projectId])
  @@check(expression: sql`port BETWEEN 1 AND 65535`, name: "preview_port_range")
}
```

- **Migration chaining:** Because INF-54's `20261225T1717_init_settings` has no `refs/db.json`, plan the new migration explicitly with `--from 20261225T1717_init_settings`, then verify upgrade against Postgres 18 with `prisma db migrate --no-advance-ref` and `prisma db verify`.
- **Test cleanup:** Update `apps/api/test/empty-tables.ts` to `TRUNCATE "Settings", "Project" CASCADE`.
- **Deterministic read order:** `Repo` by `position ASC` (preserves user-defined start folder); `Service`, `ServiceVariable`, and `Preview` by `name ASC`; `ServiceMount` by `path ASC`. This makes `sofa project export` diff-stable in Git without extra order columns.

### 2. Shared Contract & YAML Codec (`packages/contract`)

**Validation rules** (enforced once in `ProjectConfigSchema`, which uses `z.strictObject` so unknown YAML/JSON keys fail immediately):

| Field | Rule |
| --- | --- |
| `name` | `/^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/` (1–63 chars; allows `watch_club`, `watch-club`, `life`) |
| `size` | `"small" \| "large"` (default `"small"`) |
| `setupCommand`, `devCommand`, `instructions` | Optional non-blank string (`value.trim().length > 0`) |
| `secretName` | Optional K8s DNS-1123 subdomain: max 253 chars, `/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/` |
| `readToolsUrl`, `writeToolsUrl` | Optional valid `https://` URL with no embedded credentials (`!url.username && !url.password`) |
| `maxWorkspaces` | Optional integer `>= 1` |
| `paused` | Boolean (default `false`) |
| `repos` | Optional array (default `[]`; empty allowed). Unique `name` within project (reported at `repos.<idx>.name`). Array order becomes `Repo.position` (`0..n-1`). |
| `repos[].name` | Single safe directory segment `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/` (not `.` or `..`) |
| `repos[].url` | Valid `https://` URL, no embedded credentials (`!url.username && !url.password`), non-root path (`url.pathname !== '/'`), and no `#fragment` |
| `repos[].defaultBranch` | Default `"main"`; 1–255 chars enforcing `git-check-ref-format` branch rules: no ASCII control chars/DEL/space, no `~ ^ : ? * [ \`, no leading `-` or `/`, no trailing `/` or `.`, no `//`, no `..`, no `@{`, not standalone `@`, and no path segment starting with `.` or ending with `.lock` |
| `repos[].access` | `"read" \| "branches" \| "direct"` (default `"branches"`) |
| `services` | Optional array (default `[]`; empty allowed). Unique `name` within project (`services.<idx>.name`). |
| `services[].name` | K8s DNS-1123 container name `/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/`; cannot equal `workspace` or start with `sofa-` or `init-` |
| `services[].image` | Strict pinned OCI reference: optional registry (`hostname[:port]` with `.`, `:`, or `localhost`), lowercase repo path (`[a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*`), and **required** pin: `:tag` (`[A-Za-z0-9_][A-Za-z0-9._-]{0,127}`, never `latest` case-insensitively) and/or `@sha256:[a-f0-9]{64}` (no whitespace, rejects untagged `postgres`, `registry:5000/img`, `:latest`, and `:latest@sha256:...`) |
| `services[].variables` | Optional `Record<string, string>` (default `{}`). Keys match `/^[A-Za-z_][A-Za-z0-9_]*$/`. Values must be strings (no silent coercion). |
| `services[].mounts` | Optional array of `{ path, folder }` (default `[]`). Unique `path` per service (`services.<si>.mounts.<mi>.path`). Both reject `//`, `\`, and control chars (`[\x00-\x1f\x7f]`). `path`: absolute POSIX path (`/` prefix, not `/`, no `.`/`..` segments, no trailing `/`, and not `/proc`, `/sys`, or `/dev` or any subpath under them). `folder`: relative workspace path (no leading/trailing `/`, no `.`/`..` segments, non-empty). |
| `previews` | Optional array (default `[]`; empty allowed). Unique `name` (`previews.<idx>.name`) and unique `port` (`previews.<idx>.port`) within project. |
| `previews[].name` | `/^[a-z](?:[a-z0-9-]{0,28}[a-z0-9])?$/` (1–30 chars so `<name>-<32-char-token>` stays within the 63-char DNS label limit) |
| `previews[].port` | Integer `1..65535` |

**Response schemas** (plain `z.object` so older CLIs ignore future additive fields):

```ts
export const ValidationDetailSchema = z.object({
  path: z.string(),
  message: z.string(),
});

// ErrorEnvelopeSchema (from INF-54) gains optional error.details:
export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    minVersion: z.string().optional(),
    details: z.array(ValidationDetailSchema).optional(),
  }),
});
```

- `ProjectConfigSchema` (input, `z.strictObject`) defines `{ name, size, setupCommand, devCommand, instructions, secretName, readToolsUrl, writeToolsUrl, maxWorkspaces, paused, repos, services, previews }`.
- `ProjectSchema` (response, `z.object`) returns `{ id, ...ProjectConfig fields, preparedAt, prepareError, createdAt, updatedAt }` with child arrays `{ name, url, defaultBranch, access }`, `{ name, image, variables, mounts }`, and `{ name, port }` (omitting internal child UUIDs and `position`).
- `ProjectSummarySchema` returns `{ id, name, size, paused, repoCount, serviceCount, previewCount, preparedAt, prepareError, createdAt, updatedAt }`; `ProjectListResponseSchema` wraps `{ projects: ProjectSummary[] }`.

**YAML codec exports (`packages/contract`):**
- `parseProjectYaml(source: string): ParseProjectYamlResult` — parses with `yaml` `2.9.1` (YAML 1.2 Core Schema, `uniqueKeys: true`), then validates with `ProjectConfigSchema`. Returns `{ ok: true, config }` or `{ ok: false, errors: ValidationDetail[] }`.
- `formatProjectYaml(config: ProjectConfig): string` — explicitly picks **only** `ProjectConfig` keys (so passing an API `Project` never leaks `id`/`createdAt`/`updatedAt`/`preparedAt`/`prepareError`), uses stable key order, omits `null` fields, omits `paused` when `false`, omits empty `repos`/`services`/`previews`/`variables`/`mounts`, lets `yaml.stringify` choose block chomping (`|` vs `|-`) so multiline strings with or without trailing `\n` round-trip identically, and ends with a single trailing `\n`.
- `renderProjectTemplate(name?: string): string` — commented starter YAML for `sofa project new [name]`.

Canonical YAML example (matching `docs/spec.md`):

```yaml
name: watch_club
size: large
setupCommand: ./scripts/sofa-setup.sh
devCommand: process-compose up
secretName: sofa-project-watch-club
repos:
  - name: watch_club
    url: https://github.com/nat-e/watch_club.git
    defaultBranch: main
    access: branches
services:
  - name: db
    image: postgres:18.3-trixie
    variables:
      POSTGRES_HOST_AUTH_METHOD: trust
    mounts:
      - path: /var/lib/postgresql/18/docker
        folder: services/db
  - name: radarr
    image: lscr.io/linuxserver/radarr:6.2.1
    mounts:
      - path: /config
        folder: services/radarr
      - path: /media
        folder: watch_club/tmp/catalog
previews:
  - name: web
    port: 5173
```

Minimal life project YAML (valid with zero repos, services, or previews):

```yaml
name: life
size: small
instructions: |
  Personal assistant and accounting workspace.
```

### 3. Private REST API (`apps/api`, `:8081` under `/v1/*`)

All routes sit behind INF-54's `x-sofa-cli-version` middleware and use JSON. `apps/api/src/app.ts`'s `ApiErrorCode` union gains `'VALIDATION_ERROR'` and `'PROJECT_ALREADY_EXISTS'`, and `errorEnvelope` accepts optional `details`. Malformed JSON request bodies return `400 VALIDATION_ERROR`.

| Method & Path | Request | Success | Error codes |
| --- | --- | --- | --- |
| `GET /v1/projects` | — | `200` `ProjectListResponse` (ordered by `name ASC`) | `426`, `503` |
| `POST /v1/projects` | `ProjectConfig` JSON | `201` `Project` + `Location` | `400 VALIDATION_ERROR`, `409 PROJECT_ALREADY_EXISTS`, `426`, `503` |
| `GET /v1/projects/:name` | — | `200` `Project` | `404 NOT_FOUND`, `426`, `503` |
| `PUT /v1/projects/:name` | `ProjectConfig` JSON (`body.name === :name`) | `200` `Project` | `400 VALIDATION_ERROR`, `404 NOT_FOUND`, `426`, `503` |

**Atomic replace semantics (`PUT /v1/projects/:name`):**
- If `body.name !== :name`, return `400 VALIDATION_ERROR` (with `details: [{ path: "name", message: "Project name cannot be changed" }]`) before opening a transaction.
- Runs inside a single `db.transaction(async (tx) => ...)` using **sequential `await`s** (never `Promise.all`, which Prisma 8 transactions reject with `RUNTIME.TRANSACTION_SUSPENDED`):
  1. Fetches the `Project` by `:name` (returns `404` if absent).
  2. Updates user-authored columns on `Project` (preserving `id`, `name`, `preparedAt`, `prepareError`, `createdAt`, bumping `updatedAt`).
  3. Deletes existing `Repo`, `Service` (cascading to `ServiceVariable` and `ServiceMount`), and `Preview` rows for `project.id`, then inserts the new rows sequentially (assigning `Repo.position = index`).
  4. Returns the reloaded `Project` in deterministic order. Any failure rolls back the entire transaction cleanly.

```mermaid
sequenceDiagram
  participant CLI as sofa project edit
  participant ED as $VISUAL / $EDITOR
  participant API as sofa-api (:8081)
  participant PG as Postgres 18

  CLI->>API: GET /v1/projects/watch_club
  API->>PG: SELECT project + children
  PG-->>API: Project rows
  API-->>CLI: 200 Project
  CLI->>CLI: formatProjectYaml -> temp .yaml (0600)
  loop Until saved, unchanged, or aborted
    CLI->>ED: open temp .yaml
    ED-->>CLI: exit 0 (non-zero aborts & cleans up)
    alt Unchanged from fetched config (ignoring leading # ! banner)
      CLI-->>CLI: print "No changes made.", exit 0
    else Changed
      CLI->>CLI: parseProjectYaml (local Zod validation)
      alt Invalid YAML / schema
        CLI->>CLI: prepend "# ! ..." error banner, prompt retry
      else Valid
        CLI->>API: PUT /v1/projects/watch_club
        API->>PG: BEGIN; update + replace children; COMMIT
        alt 200 OK
          API-->>CLI: 200 Project
          CLI-->>CLI: print "Updated project watch_club", exit 0
        else 400 / 404 / 409 / 5xx / network error
          API-->>CLI: ErrorEnvelope or network failure
          CLI->>CLI: prepend "# ! ..." error banner, prompt retry
        end
      end
    end
  end
```

### 4. CLI Interface (`apps/cli`)

- **Newline ownership (`apps/cli/src/main.ts`):** Switch `console.log(output)` to `process.stdout.write(output.endsWith('\n') ? output : `${output}\n`)` so `sofa project export <name>` emits exactly one trailing `\n` (not `\n\n`).
- **URL safety:** Always encode `:name` with `encodeURIComponent(name)` so `sofa project export ../status` cannot traverse paths.

| Command | Behavior |
| --- | --- |
| `sofa projects [--json]` | Calls `GET /v1/projects`. Prints aligned table (`NAME`, `SIZE`, `REPOS`, `SERVICES`, `PREVIEWS`, `PAUSED`), `"No projects yet."` when empty, or raw JSON with `--json`. |
| `sofa project new [name] [--file <path> \| -f <path>]` | Without `--file`: requires TTY, opens `$VISUAL` -> `$EDITOR` -> `vi` on a `0600` temp `.yaml` seeded by `renderProjectTemplate(name)`; exits `0` ("Aborted; no project created.") if left unchanged or blank; validates and `POST`s with retry-on-error loop. With `--file` (`-` for stdin): parses file directly (if positional `[name]` is given, either fills missing `name` or rejects a conflicting `name`), prints per-field `details` on `400`, `POST`s once, exits `0` or `1`. |
| `sofa project edit <name> [--file <path> \| -f <path>]` | Fetches `GET /v1/projects/:name`. Without `--file`: requires TTY, edits formatted YAML in `$VISUAL`/`$EDITOR`/`vi`, skips `PUT` (exits `0`) if unchanged after stripping any leading contiguous `# ! ` banner, sends `PUT`, retries on validation/API/network error without losing edits. With `--file` (`-` for stdin): applies file directly via `PUT` (rejecting mismatched `name`), prints per-field `details` on `400`. |
| `sofa project export <name>` | Fetches `GET /v1/projects/:name` and writes `formatProjectYaml(project)` to stdout with a single trailing newline and no extra text. |

- **Temp file & signal hygiene:** temp files use `0600` mode in `os.tmpdir()` and are cleaned up on normal exit, non-zero editor exit (e.g. Vim `:cq`), spawn failure (`ENOENT` prints a clear hint about `$EDITOR`), and `SIGINT`/`SIGTERM`. If a user declines retry after an error, print the error cleanly and exit `1`.
- **Editor invocation:** splits `$VISUAL` / `$EDITOR` respecting shell quotes (e.g. `code --wait`, `nvim -u NONE`) without invoking a shell on the temp filename.

## Key Decisions & Assumed Defaults

**Decisions:**
- **Address project routes by `:name` (`/v1/projects/:name`) with `Uuid` PK internally, immutable `name`:** CLI commands take human project names (`sofa project edit watch_club`), so `:name` eliminates list-and-scan round trips, `Project.id` (`Uuid` v7) anchors foreign keys cleanly, and immutable `name` keeps `PUT` idempotent and prevents silent renames from `--file`.
- **Omit `ETag`/`If-Match` in INF-56:** Sofa is single-user and agents can never edit projects (`docs/spec.md`), so optimistic locking on `Project` adds concurrency/UX complexity with no real benefit.
- **Defer `DELETE /v1/projects/:name` to INF-57:** No CLI caller exists in INF-56 and INF-57 defines workspace lifecycle / `onDelete: Restrict` semantics.
- **Same `camelCase` keys in YAML and JSON:** `ProjectConfigSchema` validates both directly with zero key-renaming translation layer.
- **Single YAML codec in `packages/contract` using `yaml` (`2.9.1`):** Zero native dependencies (CJS/ESM compatible JS running cleanly in Node 26, Vitest, and `bun build --compile`), YAML 1.2 Core Schema (avoids YAML 1.1 Norway-problem booleans), and `uniqueKeys: true` catches duplicate keys.
- **`z.strictObject` for config input, `z.object` for API responses:** Catches YAML typos (`setup_command`, `servcies`) immediately on write while keeping CLI reads forward-compatible with additive fields in Phases 2–4.
- **Replace children atomically inside one Postgres transaction on `PUT`:** Matches the parent spec ("checks it, then saves it to these tables in one transaction"), avoids complex child-diffing bugs, and keeps every write all-or-nothing.
- **Prisma 8 domain `enum`s (`@@type("pg/text@1")`) and `@@check` in `contract.prisma`:** Emits Postgres `CHECK` constraints managed directly by `prisma migration plan` and verified by `prisma db verify`.

**Assumed defaults:**
- **`maxWorkspaces` is nullable (`null` = no per-project cap beyond global limits):** Keeps minimal project YAML clean without forcing an arbitrary per-project default.
- **`services[].variables` is a `Record<string, string>` map in YAML/JSON:** Much cleaner to edit than `{ name, value }` arrays while still storing normalized `ServiceVariable` rows in Postgres.

## Acceptance Criteria (Test Gate)

- [ ] **Migration & contract:** `prisma contract emit`, `prisma migration plan --from 20261225T1717_init_settings`, `prisma db migrate --no-advance-ref`, and `prisma db verify` succeed against Postgres 18 with all 6 tables, all 3 `CHECK` constraints, unique constraints, and `onDelete: Cascade` FKs; zero JSON columns exist. SQL integration tests confirm the Postgres `CHECK` constraints and cascade deletes directly.
- [ ] **Validation rules (`packages/contract`):** Unit tests pass for valid full Watch Club config, minimal life project (no repos/services/previews), and reject: invalid project/repo/service/preview names, reserved service names (`workspace`, `sofa-*`, `init-*`), untagged/`:latest`/malformed OCI images (including `registry:5000/img`, `:latest@sha256:...`, uppercase digests), `http://` or credential-bearing (`https://user:pass@...`) or root-only repo URLs, invalid `git-check-ref-format` branch names, invalid DNS-1123 `secretName`, `..`/`//`/`\`/control-char/absolute `ServiceMount.folder`, relative/`/`/`/proc`/`/sys`/`/dev` `ServiceMount.path`, out-of-range or duplicate preview ports, duplicate repo/service/preview/mount names, non-string variable values, duplicate YAML keys, and unknown YAML keys.
- [ ] **YAML round-trip:** `parseProjectYaml(formatProjectYaml(config))` equals `config` for Watch Club, life projects, and multiline `instructions` both with and without a trailing newline; `formatProjectYaml(apiProject)` strips server-owned metadata (`id`, `createdAt`, etc.) and ends with a single `\n`.
- [ ] **API integration (Postgres 18):** `POST`, `GET` (list + single), and `PUT` (update + child replacement) work end-to-end; `PUT` rolls back completely when a failure occurs *after* child deletion inside the transaction; `PUT` rejects name changes with `400 VALIDATION_ERROR` and preserves `id`, `preparedAt`, `prepareError`, and `createdAt`; duplicate names return `409`; missing projects return `404`; malformed JSON and invalid payloads return `400 VALIDATION_ERROR` with `error.details`; `public` and `internal` listeners return `404` for `/v1/projects`.
- [ ] **CLI behavior:** `sofa projects` (table, empty state, `--json`), `sofa project new`, `sofa project edit`, and `sofa project export` (single trailing `\n`, `encodeURIComponent` safety) work against the local API; `--file` and stdin (`-`) work non-interactively and print field `details`; interactive `edit` skips `PUT` when unchanged (ignoring leading `# ! ` banner); validation, `409`, and transient `5xx`/network errors re-open the editor preserving unsaved edits; non-zero editor exit (`:cq`), spawn failure, and abort clean up temp files cleanly.
- [ ] **Build & checks:** `pnpm check`, `pnpm test`, and `pnpm --filter @sofa/cli build` (`bun build --compile`) pass cleanly.

**High-risk areas (human diff check required):** Prisma migration SQL (`CHECK` constraints, unique constraints, `onDelete: Cascade`), OCI image tag/digest validation, and path-traversal validation for `ServiceMount.folder`, `ServiceMount.path`, and `Repo.name`.
