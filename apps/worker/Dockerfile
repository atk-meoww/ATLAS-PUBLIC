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
COPY apps/worker ./apps/worker

RUN pnpm db:generate \
  && pnpm --filter @atlas/worker... build \
  && pnpm --filter @atlas/worker --prod --legacy deploy /deploy/worker \
  && copied=0 \
  && for prisma_src in /app/node_modules/.pnpm/@prisma+client@*/node_modules/.prisma; do \
       [ -d "$prisma_src" ] || continue; \
       for prisma_dest_parent in /deploy/worker/node_modules/.pnpm/@prisma+client@*/node_modules; do \
         [ -d "$prisma_dest_parent" ] || continue; \
         rm -rf "$prisma_dest_parent/.prisma"; \
         cp -r "$prisma_src" "$prisma_dest_parent/.prisma"; \
         copied=1; \
       done; \
     done \
  && test "$copied" -eq 1 \
  && rm -rf /deploy/worker/src /deploy/worker/.turbo /deploy/worker/tsconfig*.json /deploy/worker/vitest.config.* \
  && rm -rf /deploy/worker/node_modules/@atlas/*/src /deploy/worker/node_modules/@atlas/*/.turbo /deploy/worker/node_modules/@atlas/*/tsconfig*.json /deploy/worker/node_modules/@atlas/*/vitest.config.*

FROM base AS runtime

ENV NODE_ENV=production
ENV WORKER_HEALTH_HOST=0.0.0.0
ENV WORKER_HEALTH_PORT=4001

COPY --from=builder --chown=node:node /deploy/worker /app

RUN mkdir -p /data && chown node:node /data

USER node

EXPOSE 4001

HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=5 CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.WORKER_HEALTH_PORT || 4001) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/main.js"]
