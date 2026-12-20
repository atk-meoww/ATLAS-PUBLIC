# syntax=docker/dockerfile:1

FROM node:22-slim AS base

ENV PNPM_HOME="/pnpm"
ENV COREPACK_HOME="/usr/local/share/corepack"
ENV PATH="$PNPM_HOME:$PATH"

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p "$PNPM_HOME" "$COREPACK_HOME" \
  && corepack enable \
  && corepack prepare pnpm@11.25.0 --activate \
  && chmod -R a+rX "$PNPM_HOME" "$COREPACK_HOME"

WORKDIR /app

FROM base AS deps

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/desktop/package.json ./apps/desktop/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/worker/package.json ./apps/worker/package.json
COPY packages/ai-sdk/package.json ./packages/ai-sdk/package.json
COPY packages/api-client/package.json ./packages/api-client/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/database/package.json ./packages/database/package.json
COPY packages/logger/package.json ./packages/logger/package.json
COPY packages/shared-types/package.json ./packages/shared-types/package.json

RUN pnpm install --frozen-lockfile

FROM deps AS builder

COPY packages/shared-types ./packages/shared-types
COPY packages/contracts ./packages/contracts
COPY packages/logger ./packages/logger
COPY packages/database ./packages/database
COPY packages/ai-sdk ./packages/ai-sdk
COPY apps/api ./apps/api

RUN pnpm db:generate \
  && pnpm --filter @atlas/api... build

FROM builder AS migrate

ENV NODE_ENV=production

RUN mkdir -p /data && chown node:node /data

USER node

CMD ["pnpm", "--filter", "@atlas/database", "exec", "prisma", "migrate", "deploy"]

FROM builder AS deploy

RUN pnpm --filter @atlas/api --prod --legacy deploy /deploy/api \
  && copied=0 \
  && for prisma_src in /app/node_modules/.pnpm/@prisma+client@*/node_modules/.prisma; do \
       [ -d "$prisma_src" ] || continue; \
       for prisma_dest_parent in /deploy/api/node_modules/.pnpm/@prisma+client@*/node_modules; do \
         [ -d "$prisma_dest_parent" ] || continue; \
         rm -rf "$prisma_dest_parent/.prisma"; \
         cp -r "$prisma_src" "$prisma_dest_parent/.prisma"; \
         copied=1; \
       done; \
     done \
  && test "$copied" -eq 1 \
  && rm -rf /deploy/api/src /deploy/api/.turbo /deploy/api/tsconfig*.json /deploy/api/vitest.config.* \
  && rm -rf /deploy/api/node_modules/@atlas/*/src /deploy/api/node_modules/@atlas/*/.turbo /deploy/api/node_modules/@atlas/*/tsconfig*.json /deploy/api/node_modules/@atlas/*/vitest.config.*

FROM base AS runtime

ENV NODE_ENV=production
ENV API_HOST=0.0.0.0
ENV API_PORT=4000

COPY --from=deploy --chown=node:node /deploy/api /app

RUN mkdir -p /data && chown node:node /data

USER node

EXPOSE 4000

HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=5 CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.API_PORT || 4000) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/main.js"]
