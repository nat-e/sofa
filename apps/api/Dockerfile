# syntax=docker/dockerfile:1
# The control plane. Runs `node src/main.ts` by default, and `prisma db migrate --no-advance-ref` to
# migrate the database before that. Build it from the repository's root.

FROM node:26.15.1-trixie-slim AS dependencies
RUN npm install --global pnpm@11.12.0
WORKDIR /app
# Only the manifests, so code changes don't reinstall the dependencies
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/contract/package.json packages/contract/
RUN pnpm install --frozen-lockfile --prod --filter @sofa/api...

FROM node:26.15.1-trixie-slim
WORKDIR /app/apps/api
COPY --from=dependencies /app /app
COPY packages/contract/src /app/packages/contract/src
COPY apps/api/prisma.config.ts ./
COPY apps/api/migrations migrations
COPY apps/api/src src

ENV NODE_ENV=production
ENV PATH="/app/apps/api/node_modules/.bin:${PATH}"
# The filesystem can be read-only, except for /tmp
ENV HOME=/tmp
# Keeps the prisma CLI from sending usage data
ENV DO_NOT_TRACK=1
ARG SOFA_VERSION=dev
ENV SOFA_VERSION=${SOFA_VERSION}

USER 1000:1000
EXPOSE 8080 8081 8082
CMD ["node", "src/main.ts"]
