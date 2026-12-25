# Sofa

Runs coding agents in workspaces on klabs, and lets the Mac reach them over Tailscale. `docs/spec.md` describes the product, `docs/specs` each change.

- `packages/contract`: what the API and the CLI share, as Zod schemas and constants, and the YAML format of projects. Imports nothing from Node, HTTP or Prisma
- `apps/api`: the control plane. Its public, private and internal listeners each serve their own routes: only the private one serves `/v1/*`
- `apps/cli`: the `sofa` command, compiled into a binary with Bun

The API and the CLI only share code through `packages/contract`.

## Commands

`mise.toml` pins Node, pnpm and Bun, and sets `DATABASE_URL` to the local Postgres: run `mise install` first. After changing a version there, run `mise lock`.

- `pnpm db` starts Postgres in Docker, which the tests need
- `pnpm check` runs Biome, the type checks and Prisma's migration check. `pnpm fix` formats the code
- `pnpm test` runs the tests. The API's use a database of their own, created for each run
- `pnpm build` compiles the CLI to `apps/cli/dist/sofa`
- `pnpm --filter @sofa/api dev` starts the API, after `pnpm --filter @sofa/api migrate`
- `scripts/smoke-test.sh <image>` checks an image built from `apps/api/Dockerfile`, with the compiled CLI

Run `pnpm check`, `pnpm test`, `pnpm build` and `pnpm --filter @sofa/api contract && git diff --exit-code` before each push.

## Rules

- Load the `software-design` and `typescript` skills before writing code
- Node runs the API's TypeScript as is: import files with their `.ts` extension, and only use syntax Node can strip, so no enums or parameter properties
- To change the database, edit `apps/api/src/prisma/contract.prisma`, then in `apps/api` run `pnpm contract` and `pnpm prisma migration plan --from <last migration> --name <change>`. Review the SQL it prints, and commit everything it writes
- Never edit a migration that is on `main`: klabs has already run it
- Older CLIs must keep working: only add response fields, or raise `MIN_CLI_VERSION`
