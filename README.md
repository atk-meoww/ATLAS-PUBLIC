# ATLAS — AI Developer Workspace

[![CI](https://github.com/atk-meoww/ATLAS/actions/workflows/ci.yml/badge.svg)](https://github.com/atk-meoww/ATLAS/actions/workflows/ci.yml)

> **Note:** CI is defined in `.github/workflows/ci.yml` and runs on GitHub Actions for `atk-meoww/ATLAS`. It has not executed yet; the badge becomes meaningful after the first push.

ATLAS is a modular AI Developer Workspace built around strict tenant isolation, explicit GitHub-only code indexing, grounded AI answers with verified code citations, and human-in-the-loop safety across Web, Desktop, and a loopback-only Python Local Agent.

## Implemented Features

### P0 — Core Workspace, Indexing, Code Intelligence, & Bug Intelligence

- **Authentication & Multi-Tenant Workspaces:** Cookie-based `HttpOnly` sessions, Argon2/scrypt password hashing, workspace memberships, server-side RBAC (`OWNER`, `ADMIN`, `DEVELOPER`, `VIEWER`), and structured `audit_logs`.
- **GitHub App & Explicit Repository Selection:** GitHub OAuth + GitHub App installation linking, AES-256-GCM encrypted token storage with key versioning, signature- and replay-protected webhooks, and explicit per-repository selection (`selected = true` required; no automatic full-account indexing) with `manual`, `webhook`, and `scheduled` sync policies.
- **BullMQ Async Queue & Incremental Indexing:** Configurable concurrency, rate limits, retry with exponential backoff, job deduplication, heartbeat/lease fencing, pause/resume/cancel, commit-SHA + content-hash incremental indexing, and Float32 `Bytes` (`BLOB`) embeddings stored in SQLite `code_chunks` (`sourceType = 'GITHUB_CODE'`, WAL mode + `busy_timeout`).
- **Code Intelligence Q&A & Hybrid Search:** Lexical (SQLite FTS5 `code_chunks_fts` + substring parity), semantic (application-side Float32 cosine similarity over a bounded candidate set controlled by `SEMANTIC_SEARCH_MAX_CANDIDATES`, default `2000`), and structural search scoped strictly to authorized selected workspace repositories, returning grounded answers with verified `repository`, `branch`, `commitSha`, `filePath`, and line-range citations or an honest `insufficientContext` response.
- **Bug Intelligence:** Stack-trace, log, and test-failure ingestion separating **Observed Evidence** from **Ranked Hypotheses** and **Suggested Next Step**, plus commit-anchored unified diff **Patch Previews** that never auto-apply without explicit human approval.

### P1 — Google Drive Docs, Antigravity Bridge, Electron Desktop, & Python Local Agent

- **Google Drive Document Integration:** Explicit file/folder selection and `DRIVE_SYNC` chunk extraction strictly tagged `sourceTag = 'document'` (`GOOGLE_DRIVE_DOCUMENT`), isolated so Drive documents are never indexed or cited as codebase sources.
- **Antigravity Context Handoff Bridge:** Portable JSON (`1.0`) and Markdown context bundle export (task objective, bug context, file slices, Drive doc refs, constraints) plus diff/report import validation against `baseCommitSha` and path-safety checks (never auto-applied).
- **Electron Desktop Shell (`apps/desktop`):** Hardened Electron shell (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, strict CSP without bare `ws:`/`wss:` wildcards) wrapping the Web UI with offline fallback and Local Agent loopback bridge.
- **Python 3.13 Local Agent (`agents/local-agent`):** Loopback-only HTTP service (`127.0.0.1` / `::1`), short-lived pairing code exchange, expiring scoped device tokens, repository-bound directory allowlists, and single-use human consent previews before file writes, tests, package installs, or shell commands.

### P2 — Virtual Lab, Advanced Collaboration, & Advanced Multi-Agent

- **Virtual Lab Assistant (`P2-M10`):** Host CPU/memory/disk and hypervisor (`VBoxManage` / Hyper-V) readiness checks, official Kali Linux download & SHA-256/GPG verification guidance, `NAT` / isolated networking by default (`BRIDGED` requires separate dual confirmation), snapshot-before-change enforcement, and consent-gated `VBoxManage` execution via the Python Local Agent.
- **Advanced Collaboration via Socket.IO (`P2-M11`):** Workspace-scoped Socket.IO gateway (`/collaboration`) with cookie authentication, strict `Origin` checks, per-join/per-emit session & membership re-validation, immediate idle socket eviction on logout/removal/demotion, Redis TTL presence (with in-memory TTL fallback), Redis Pub/Sub (`atlas:realtime:events`) live `job:status` / `bug:status` / `patch:status` broadcasts, threaded comments on bug reports and patch proposals, workspace-scoped `@mentions` & persisted `workspace_notifications`, secret redaction, strict Zod payload validation, and sliding-window rate limiting.
- **Advanced Multi-Agent Bug Analysis (`P2-M12`):** Bounded sequential `planner → retriever → analyst → reviewer` pipeline inside `AI_ANALYSIS` with strict Zod stage contracts, non-bypassable programmatic citation & unified-diff reviewer gates (downgrading uncited hypotheses and rejecting unsafe/untargeted diffs), zero tool/shell/file-write execution, `PREVIEW` + `NOT_RUN` patch invariants, configurable stage/token/timeout limits (`AI_MULTI_AGENT_*`), and secret-redacted persisted `bug_analysis_stage_traces` surfaced in the Bugs UI.

## Core Security & Source Policies

- **GitHub-only code sources:** Code is retrieved exclusively from authenticated GitHub accounts and repositories explicitly selected by the user via an authorized GitHub App.
- **No automatic full-account or disk scanning:** Repositories and local directories are never scanned or indexed without explicit selection / allowlist approval.
- **Google Drive is documents-only:** Drive attachments, logs, and documents (`sourceTag = 'document'`) are never treated or cited as code.
- **No auto-apply & no AI tool execution:** AI patch previews (`PREVIEW` / `NOT_RUN`) and Antigravity imported diffs never auto-apply, and multi-agent stages have zero tool, shell, or Local Agent execution capability.
- **Secret redaction:** Credentials, tokens, and sensitive patterns are scrubbed before persistence, logging (`@atlas/logger`), AI prompts (`@atlas/ai-sdk`), and Socket.IO broadcasts.

## Prerequisites

- **Node.js** `>= 22.0.0` (verified with `v24.14.0`)
- **pnpm** `11.x` (verified with `11.25.0`)
- **Docker** (for **Redis**, which is **still required** for BullMQ queues, Socket.IO collaboration presence, and Redis Pub/Sub; SQLite is a local file database and requires no database container)
- **Python** `>= 3.13` (for the Python Local Agent in `agents/local-agent`)

## Monorepo Layout

```text
atlas/
├─ .github/
│  └─ workflows/
│     └─ ci.yml            # GitHub Actions CI (checks, agent, integration, docker)
├─ apps/
│  ├─ api/                 # NestJS backend API, Socket.IO gateway, & multi-stage Dockerfile (migrate + runtime)
│  ├─ desktop/             # Electron desktop shell (CSP, preload bridge, offline fallback)
│  ├─ web/                 # Next.js App Router workspace UI, /health route, & multi-stage Dockerfile
│  └─ worker/              # BullMQ workers, indexers, multi-agent bug analysis, Redis pub, & Dockerfile
├─ agents/
│  └─ local-agent/         # Python 3.13 loopback-only Local Agent + pytest/ruff/mypy suite
├─ packages/
│  ├─ ai-sdk/              # LLM & embedding provider adapters, redaction, prompt builders, validators
│  ├─ api-client/          # Typed cookie-authenticated fetch client for the ATLAS API
│  ├─ contracts/           # Shared Zod schemas for REST, BullMQ jobs, Socket.IO, & multi-agent stages
│  ├─ database/            # Prisma SQLite schema, SQLite+FTS5 migration, WAL/vector/tenant guards, & dev seed
│  ├─ logger/              # Structured Pino logger with recursive secret redaction
│  └─ shared-types/        # Shared TypeScript domain, realtime event, and stage trace interfaces
├─ infrastructure/
│  └─ docker/              # Docker Compose for Redis (required) & --profile full stack (shared SQLite volume)
├─ scripts/
│  ├─ dev-setup.ps1               # Read-only Windows PowerShell prerequisite check & bootstrap guide
│  ├─ dev-setup.sh                # Read-only POSIX sh prerequisite check & bootstrap guide
│  ├─ run-integration-tests.mjs   # Strict opt-in runner for tests/integration (requires Redis; exits 1 if unconfigured)
│  └─ run-sqlite-integration-tests.mjs # Offline real temp SQLite + HTTP tenancy integration runner (no Redis)
├─ tests/
│  └─ integration/         # Real SQLite (FTS5 + Float32 cosine) + Redis + API/Socket.IO integration suite
├─ docs/
│  ├─ database/            # SQLite WAL backup, restore, and rollback guide
│  └─ development/         # Implementation plan
├─ .dockerignore           # Build context exclusions for Docker images
├─ .env.example            # Placeholder environment configuration (never commit .env)
├─ pnpm-workspace.yaml
└─ turbo.json
```

## How to Run

### 0. Developer Bootstrap (`scripts/dev-setup.ps1` / `scripts/dev-setup.sh`)

Run the read-only prerequisite checker before installing dependencies. Both scripts verify `node >= 22`, `pnpm 11.x`, `python >= 3.13`, and `docker` + `docker compose` without installing system software or writing `.env` secrets, then print copy-pasteable next steps (exiting non-zero if any prerequisite is missing or below the required version):

```powershell
# Windows PowerShell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dev-setup.ps1
```

```bash
# POSIX (bash / sh)
sh scripts/dev-setup.sh
```

### 1. Install Dependencies & Configure Environment

```bash
pnpm install
cp .env.example .env
```

Update `.env` placeholders (`DATABASE_URL`, `REDIS_URL`, `SESSION_SECRET`, `TOKEN_ENCRYPTION_KEY`, `SEMANTIC_SEARCH_MAX_CANDIDATES`, GitHub App / OAuth credentials, and `AI_*` / `EMBEDDING_*` provider keys). Never commit `.env` or real secrets.

- **Default SQLite URL:** `DATABASE_URL=file:../../../data/atlas.db` (relative `file:` URLs resolve relative to `packages/database/prisma/`, pointing to `<repo-root>/data/atlas.db`; no database container needed).
- **Redis is still required:** `REDIS_URL=redis://127.0.0.1:6379` is required for BullMQ job queues, Socket.IO collaboration presence, and Redis Pub/Sub (`atlas:realtime:events`).
- **Semantic search candidate cap:** `SEMANTIC_SEARCH_MAX_CANDIDATES=2000` (configurable `100`–`20000`) bounds the authorized `code_chunks` candidates fetched for application-side Float32 cosine similarity scoring (dev/demo scale tradeoff).

### 2. Start Redis and Apply SQLite Migrations

SQLite runs as an embedded local file database (`WAL` mode + `busy_timeout = 5000` + `foreign_keys = ON`) and needs no database container. **Redis is still required** for BullMQ queues, Socket.IO presence, and Pub/Sub:

```bash
docker compose --env-file .env -f infrastructure/docker/docker-compose.yml up -d
pnpm db:generate
pnpm --filter @atlas/database exec prisma migrate deploy
```

> **Same-host / shared-volume constraint:** SQLite uses a single-writer model; `apps/api`, `apps/worker`, and `prisma migrate deploy` must access the exact same local filesystem path or shared Docker volume (`atlas_sqlite_data` at `/data/atlas.db`). Never place a WAL-mode SQLite file on a network filesystem (NFS/SMB/EFS). See [`docs/database/sqlite-backup-and-rollback.md`](docs/database/sqlite-backup-and-rollback.md) for backup (`PRAGMA wal_checkpoint(TRUNCATE);`), restore, and rollback procedures.

To validate the Prisma schema without touching a live runtime:

```powershell
# PowerShell
$env:DATABASE_URL='file:../../../data/atlas.db'; pnpm db:validate
```

```bash
# POSIX (bash / zsh)
DATABASE_URL='file:../../../data/atlas.db' pnpm db:validate
```

### 3. Optional Dev-Only Seed (`pnpm db:seed`)

For local development convenience only, `pnpm db:seed` idempotently upserts a demo user (`demo@atlas.local`), workspace (`atlas-demo`, `OWNER` membership), and sample project (`demo-project`) against a configured dev SQLite database:

- Uses `ATLAS_DEV_SEED_PASSWORD` if provided; otherwise generates an ephemeral random password (`scrypt$16384$8$1$...`) and prints it once to stdout.
- Strictly **refuses to run when `NODE_ENV=production`**, when `DATABASE_URL` is missing or contains a placeholder, or when `DATABASE_URL` targets an ephemeral in-memory SQLite database (`:memory:` / `mode=memory`).

```bash
pnpm db:seed
```

### 4. Start Web, API, and Worker in Development Mode

```bash
pnpm dev
```

- **Web UI:** `http://localhost:3000`
- **API & Socket.IO (`/collaboration`):** `http://127.0.0.1:4000` (`/health`, `/ready`)
- **Worker health probe:** `http://127.0.0.1:4001/health`

### 5. Full-Stack Docker Compose (`--profile full`)

To build and run the full containerized stack (`redis`, `migrate`, `api`, `worker`, `web`) with multi-stage non-root `node:22-slim` Dockerfiles (`apps/api/Dockerfile`, `apps/worker/Dockerfile`, `apps/web/Dockerfile` and `.dockerignore`):

```bash
docker compose --env-file .env -f infrastructure/docker/docker-compose.yml --profile full up -d --build
```

- **Shared SQLite volume & loopback-only ports:** `migrate`, `api`, and `worker` share the named `atlas_sqlite_data` volume mounted at `/data` (`DATABASE_URL=file:/data/atlas.db`, single-writer same-host constraint). All published host ports bind strictly to `127.0.0.1` (`127.0.0.1:3000` -> `web`, `127.0.0.1:4000` -> `api`, `127.0.0.1:4001` -> `worker`, `127.0.0.1:6379` -> `redis`).
- **Required `.env` variables:** `--env-file .env` must supply non-placeholder values for `SESSION_SECRET` and `TOKEN_ENCRYPTION_KEY` (no secrets are baked into images or `docker-compose.yml`). `api` sets `SESSION_COOKIE_SECURE=${SESSION_COOKIE_SECURE:-false}` for loopback HTTP dev access and `web` uses `ATLAS_INTERNAL_API_URL=http://api:4000` for SSR inside the Compose network.
- **Startup & health probes:** The one-shot `migrate` service (`target: migrate`) runs `prisma migrate deploy` against `/data/atlas.db`; `api` (`/health`), `worker` (`/health`), and `web` (`/health`) start only after `migrate` succeeds (and `redis` is healthy for `api`/`worker`) and expose container `HEALTHCHECK` probes.
- **Verification note:** Container images and the `--profile full` Compose stack could not be built or started in the offline development environment (no local Docker daemon); they are validated and built by the CI `docker` job.

### 6. Set Up & Run the Python Local Agent (`agents/local-agent`)

```bash
cd agents/local-agent
python -m venv .venv
# Windows PowerShell: .venv\Scripts\Activate.ps1
# POSIX:              source .venv/bin/activate
pip install -e ".[dev]"
```

Pair a device using a short-lived pairing code generated in the Web UI (Local Agent page), save the returned `ATLAS_LOCAL_AGENT_TOKEN`, and start the loopback server:

```bash
python -m atlas_local_agent --pair <pairing-code>
python -m atlas_local_agent
```

### 7. Electron Desktop Shell (`apps/desktop`)

Note: `pnpm-workspace.yaml` sets `allowBuilds: { electron: false }` so offline installs and builds succeed without downloading the Electron binary. To compile the desktop TypeScript main/preload shell:

```bash
pnpm --filter @atlas/desktop build
```

When an Electron binary is installed in an online environment (after approving Electron's build script or installing it locally), launch the shell with:

```bash
pnpm --filter @atlas/desktop start
```

## Integration Test Suites (`pnpm test:integration:sqlite` & `pnpm test:integration`)

`tests/integration/` runs separately from `pnpm test` and `pnpm turbo run test --force` so unit/offline test counts remain isolated.

- **Offline real SQLite suite (`pnpm test:integration:sqlite`):** Invokes `scripts/run-sqlite-integration-tests.mjs` with zero Redis requirement. It provisions an ephemeral temporary SQLite database in `os.tmpdir()`, runs `prisma migrate deploy`, executes `tests/integration/database.integration.test.ts` and `tests/integration/sqlite-http-tenancy.integration.test.ts` (real NestJS `AppModule` HTTP tenancy isolation across workspaces, projects, repos, bugs, drive, handoff, local-agent, virtual-lab, and collaboration), and cleans up `.db` / `-wal` / `-shm` artifacts afterward.
- **Strict opt-in full live suite (`pnpm test:integration`):** Invokes `scripts/run-integration-tests.mjs`, which requires `ATLAS_INTEGRATION=1` plus a real non-placeholder `REDIS_URL` (and auto-provisions a temporary SQLite file in `os.tmpdir()` if `DATABASE_URL` is omitted). When unconfigured, it prints `integration suite not run: services not configured` and exits with code `1`.
- **What the full suite covers against real SQLite + Redis:**
  - Idempotent `prisma migrate deploy` for `20261219000000_init_sqlite` (34 relational tables + `code_chunks_fts`), `PRAGMA journal_mode = WAL`, `busy_timeout = 5000`, and `foreign_keys = ON`;
  - `indexing_jobs_active_idempotency_key` SQLite partial unique index rejecting duplicate active keys (`P2002` / `2067`) and `collaboration_comments_target_check` inline `CHECK` constraint;
  - SQLite FTS5 `MATCH` lexical queries on `code_chunks_fts` and application-side Float32 `Bytes` cosine similarity search via `PrismaWorkerBugAnalysisStore` and `PrismaCodeIntelligenceRepository`;
  - Real NestJS HTTP cross-workspace tenant isolation (`sqlite-http-tenancy.integration.test.ts`) plus BullMQ enqueue -> `BullMqWorkerRunner` completion, retry with exponential backoff, and concurrent enqueue deduplication;
  - Redis Pub/Sub (`atlas:realtime:events`) delivery from worker publisher to API `RealtimeEventsService` and `RedisPresenceStore` TTL expiry;
  - Real NestJS HTTP + Socket.IO `/collaboration` tenant isolation, `VIEWER` RBAC enforcement, and logout socket eviction.
- **External provider boundary:** Live external GitHub, Google Drive, and AI/LLM/Embedding provider API calls are excluded or mocked; those external integrations remain unverified against live third-party services.

```bash
# Offline real SQLite + NestJS HTTP tenancy integration tests (no Redis needed)
pnpm test:integration:sqlite

# Full SQLite + live Redis integration suite (auto-creates temp SQLite DB if DATABASE_URL is omitted)
ATLAS_INTEGRATION=1 \
REDIS_URL="redis://127.0.0.1:6379" \
pnpm test:integration
```

## GitHub Actions CI & Push Token Permissions

`.github/workflows/ci.yml` defines a least-privilege (`permissions: { contents: read }`, zero repository secrets) CI pipeline with 4 jobs:

1. **`checks`:** `pnpm install --frozen-lockfile`, `pnpm db:generate`, `pnpm db:validate`, `pnpm format:check`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm turbo run test --force`.
2. **`agent`:** Sets up Python `3.13`, installs `agents/local-agent[dev]`, and runs `ruff check`, `ruff format --check`, `mypy --strict`, and `pytest`.
3. **`integration`:** Spins up a `redis:7-alpine` service container with healthcheck, generates ephemeral CI secrets, sets `DATABASE_URL=file:/tmp/atlas-ci-integration.db`, and runs `pnpm test:integration` (`ATLAS_INTEGRATION=1`).
4. **`docker`:** Runs after `checks`, validates `docker compose -f infrastructure/docker/docker-compose.yml --profile full config -q` with ephemeral CI env vars, and builds `apps/api/Dockerfile` (`migrate` and `runtime` targets), `apps/worker/Dockerfile`, and `apps/web/Dockerfile` (`push: false`).

- **CI execution status:** `.github/workflows/ci.yml` has been validated offline for YAML syntax/structure, but has **not executed on GitHub Actions yet**.
- **Push token requirement:** Pushing `.github/workflows/*` changes to GitHub requires a GitHub token / PAT with **Workflows: Read and write** permission in addition to **Contents: Read and write**.

## Verification & Check Commands

| Command                                                             | Description                                                                                                                  |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `pnpm db:generate`                                                  | Generate Prisma Client in `@atlas/database`                                                                                  |
| `$env:DATABASE_URL='file:../../../data/atlas.db'; pnpm db:validate` | Validate Prisma SQLite schema (PowerShell; use `DATABASE_URL=... pnpm db:validate` on POSIX)                                 |
| `pnpm db:seed`                                                      | Optional dev-only SQLite seed (`demo@atlas.local`, `atlas-demo`, `demo-project`); refuses `NODE_ENV=production` & `:memory:` |
| `pnpm format:check`                                                 | Verify Prettier code formatting across the repository                                                                        |
| `pnpm build`                                                        | Build all packages and apps via Turborepo                                                                                    |
| `pnpm typecheck`                                                    | Run strict TypeScript typechecking across all workspaces and `tests/integration`                                             |
| `pnpm lint`                                                         | Run ESLint across all packages, apps, and `tests/integration`                                                                |
| `pnpm test`                                                         | Run Vitest unit/component suites (including real temp SQLite migration/FTS5/vector & static AST tenant query guard tests)    |
| `pnpm turbo run test --force`                                       | Re-run all Vitest unit/component suites uncached                                                                             |
| `pnpm test:integration:sqlite`                                      | Run offline real temporary SQLite + NestJS HTTP tenancy integration suite (no Redis required)                                |
| `pnpm test:integration`                                             | Run real SQLite + live Redis integration suite (requires `ATLAS_INTEGRATION=1` + live `REDIS_URL`)                           |
| `pnpm agent:lint`                                                   | Run Ruff lint and format checks on `agents/local-agent`                                                                      |
| `pnpm agent:typecheck`                                              | Run strict mypy checks on `agents/local-agent`                                                                               |
| `pnpm agent:test`                                                   | Run pytest suite for `agents/local-agent`                                                                                    |
