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

ARG NEXT_PUBLIC_API_URL=http://127.0.0.1:4000
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_TELEMETRY_DISABLED=1

COPY packages/shared-types ./packages/shared-types
COPY packages/contracts ./packages/contracts
COPY packages/api-client ./packages/api-client
COPY apps/web ./apps/web

RUN pnpm --filter @atlas/web... build \
  && pnpm --filter @atlas/web --prod --legacy deploy /deploy/web \
  && rm -rf /deploy/web/.next /deploy/web/src /deploy/web/.turbo /deploy/web/next.config.ts /deploy/web/vitest.config.* /deploy/web/tsconfig*.json \
  && cp -r /app/apps/web/.next /deploy/web/.next \
  && rm -rf /deploy/web/.next/cache \
  && rm -rf /deploy/web/node_modules/@atlas/*/src /deploy/web/node_modules/@atlas/*/.turbo /deploy/web/node_modules/@atlas/*/tsconfig*.json /deploy/web/node_modules/@atlas/*/vitest.config.*

FROM base AS runtime

ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
ENV NEXT_TELEMETRY_DISABLED=1

COPY --from=builder --chown=node:node /deploy/web /app

USER node

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=5 CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./node_modules/.bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]
