# syntax=docker/dockerfile:1
# The SSH and mosh server that `sofa attach` reaches over Tailscale, which only connects to
# workspaces. Build it from the repository's root.

FROM node:26.15.1-trixie-slim AS helper
RUN npm install --global pnpm@11.12.0
# The version in mise.toml
COPY --from=oven/bun:1.4.5-debian /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
# Only the manifests, so code changes don't reinstall the dependencies
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/gateway/package.json apps/gateway/
COPY packages/contract/package.json packages/contract/
RUN pnpm install --frozen-lockfile --prod --filter @sofa/gateway...
COPY tsconfig.base.json ./
COPY packages/contract packages/contract
COPY apps/gateway apps/gateway
RUN pnpm --filter @sofa/gateway build

FROM debian:trixie-slim
# sshd needs /run/sshd, a shell for ForceCommand, and an account that is not locked
RUN apt-get update \
  && apt-get install --yes --no-install-recommends mosh openssh-client openssh-server tini \
  && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
  && mkdir -p /run/sshd \
  && chmod 0755 /run/sshd \
  && groupadd --gid 1000 sofa \
  && useradd --uid 1000 --gid sofa --shell /bin/sh --create-home --password '*' sofa
COPY --from=helper /app/apps/gateway/dist/sofa-gateway-helper /usr/local/bin/
COPY images/gateway/sofa-attach images/gateway/sofa-gateway-dispatch \
  images/gateway/sofa-gateway-entrypoint /usr/local/bin/

ENV LANG=C.UTF-8
USER 1000:1000
ENTRYPOINT ["tini", "--", "/usr/local/bin/sofa-gateway-entrypoint"]
