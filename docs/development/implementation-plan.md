# ATLAS Implementation Plan

This document captures the approved implementation plan for **ATLAS** (AI Developer Workspace), structured across **P0**, **P1**, and **P2** priority gates per `PROCESS.md` and `ATLAS_MASTER_PROMPT.md`.

## Priority Gates

- **P0 (Core MVP — Phases 1–6):** Monorepo foundation, authentication & workspace RBAC/isolation, GitHub App integration & explicit repository selection, BullMQ async queue & incremental indexing, Code Intelligence & cited AI answers, Bug Intelligence & patch preview.
- **P1 (Workspace & Local Extensions — Phases 7–9):** Google Drive document integration, Antigravity context handoff bridge, Electron desktop shell & Python Local Agent.
- **P2 (Post-MVP — Phase 10):** Virtual Lab assistant, advanced collaboration, advanced multi-agent capabilities.

> **Gate Policy:** Do not start P1 until all P0 acceptance criteria are verified and approved by the user. Do not start P2 until all P1 acceptance criteria are verified and approved by the user.

---

## Approved Configurable Queue & Indexing Defaults

In addition to `PROCESS.md` §4 Phase 4 baseline limits (max 2 concurrent repo syncs, 2 indexing workers, 2 concurrent AI jobs, max 3 retries, 15-minute job timeout), all limits are environment-configurable with the following defaults:

- `MAX_CONCURRENT_REPO_SYNCS=2`
- `MAX_INDEXING_WORKERS=2`
- `MAX_CONCURRENT_AI_JOBS=2`
- `MAX_JOB_RETRIES=3`
- `JOB_TIMEOUT_MS=900000` (15 minutes)
- `MAX_CONCURRENT_SYNC_PER_WORKSPACE=1`
- `MAX_CONCURRENT_INDEX_PER_REPO=1`
- `MAX_QUEUE_DEPTH_GLOBAL=100`
- `MAX_QUEUE_DEPTH_PER_WORKSPACE=20`
- `JOB_BACKOFF_BASE_MS=5000`
- `JOB_BACKOFF_MAX_MS=300000`
- `MAX_FILE_SIZE_BYTES=524288` (512 KB)
- `MAX_FILES_PER_JOB=2000`
- `MAX_TOTAL_BYTES_PER_JOB=52428800` (50 MB)
- `RETENTION_DAYS_AFTER_DESELECT=7`
- `SEMANTIC_SEARCH_MAX_CANDIDATES=2000` (bounded candidate cap for application-side Float32 cosine similarity, configurable `100`–`20000`)

---

## Phase Breakdown & Dependencies

### P0 Milestones

#### Phase 1 — Monorepo Foundation, Infra & Observability

- **Dependencies:** Approved Phase 0 plan.
- **Scope:** `pnpm workspaces` + `Turborepo` setup, ESLint/Prettier/TypeScript/Vitest configuration, Docker Compose (`redis:7-alpine` — SQLite uses a local file DB without a database container; Redis remains required for BullMQ, presence, and Pub/Sub), `@atlas/shared-types`, `@atlas/contracts`, `@atlas/logger` (with secret & source-content redaction), `@atlas/database` (SQLite Prisma schema, WAL/`busy_timeout`/`SQLITE_BUSY` retry, Float32 vector codec, tenant query guard, & `audit_logs`), `apps/api` (NestJS health/readiness + centralized exception filter), `apps/worker` (BullMQ worker health server), `apps/web` (Next.js status foundation), `.env.example`, and `README.md`.
- **Acceptance Criteria:**
  - `pnpm install`, `pnpm db:generate`, `pnpm db:validate`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm format:check` pass.
  - API `/health` and `/ready`, Worker `/health`, and Web status page work cleanly without faking DB/Redis state.
  - Unit tests prove structured logger redacts tokens, passwords, private keys, and source code content.
  - `.env.example` contains placeholders only; no secrets or `.env` committed.

#### Phase 2 — Authentication, Workspaces, RBAC & Tenant Isolation

- **Dependencies:** Phase 1.
- **Scope:** Secure session authentication, workspaces, memberships, RBAC (`OWNER`, `ADMIN`, `DEVELOPER`, `VIEWER`), strict server-side `workspaceId` tenant isolation on every query/service (verified by runtime guards, static TypeScript AST query checks, and isolation tests — SQLite has no database-level row-level security, accepted dev/demo tradeoff 2026-12-19), and `audit_logs` recording.
- **Acceptance Criteria:**
  - Every business endpoint enforces authentication and server-side RBAC.
  - Integration/authorization tests prove Workspace A cannot read/modify/delete Workspace B resources.
  - Sensitive actions emit structured audit log entries without secrets.

#### Phase 3 — GitHub App Integration & Explicit Repository Selection

- **Dependencies:** Phase 2.
- **Scope:** GitHub OAuth identity verification + GitHub App installations, AES-256-GCM at-rest token encryption with `keyVersion` & rotation support, paginated repository listing, explicit repository opt-in/opt-out (`manual` default sync, never auto-index all), HMAC-SHA256 webhook verification + delivery ID replay protection, immediate sync halt + token invalidation on disconnect/revoke.
- **Acceptance Criteria:**
  - Only explicitly selected repositories belonging to an active installation can enqueue sync jobs (enforced server-side).
  - Unsigned, invalid, or replayed webhooks are rejected; events for unselected/revoked repos are acknowledged and ignored.
  - Disconnect/revoke halts queued/running syncs and removes/invalidates stored credentials.

#### Phase 4 — Async Job Queue (BullMQ) & Incremental Indexing

- **Dependencies:** Phase 3.
- **Scope:** BullMQ workers + SQLite job state (`sync_runs`, `indexing_jobs`, `code_files`, `code_chunks` in WAL mode with `busy_timeout`, bounded `SQLITE_BUSY` retry, same-host/shared-volume deployment, and `PRAGMA wal_checkpoint(TRUNCATE);` backup/restore procedures in `docs/database/sqlite-backup-and-rollback.md`), configurable concurrency & rate limiting (`Retry-After`), exponential backoff + jitter (distinguishing retryable vs permanent failures), deduplication per `(workspaceId, repositoryId, commitSha, jobType)` enforced by a SQLite partial unique index, incremental indexing via commit SHA + content hash (renames/deletes, exclusion rules), pause/resume/cancel, backpressure, and queue monitoring API/UI.
- **Acceptance Criteria:**
  - Duplicate enqueues attach to existing active jobs.
  - Jobs re-verify repository selection and installation validity before executing.
  - Mid-run cancellation leaves no half-written index state.
  - Workspace isolation prevents one workspace at its concurrency limit from starving another.

#### Phase 5 — Code Intelligence & Grounded AI Q&A with Citations

- **Dependencies:** Phase 4.
- **Scope:** Hybrid lexical (SQLite FTS5 `code_chunks_fts` + substring parity) + semantic (application-side Float32 `Bytes` cosine similarity bounded by `SEMANTIC_SEARCH_MAX_CANDIDATES`) + structural retrieval scoped strictly to authorized selected repositories; `@atlas/ai-sdk` with secret redaction, delimited untrusted data sections (prompt-injection defense), structured citations `(repository, branch, commitSha, filePath, startLine, endLine)` validated against indexed commits, stale index warnings, and honest insufficient-context responses.
- **Acceptance Criteria:**
  - Every code claim carries verified structured citations.
  - Cross-workspace or unselected-repo context leakage is impossible and covered by tests.
  - Secrets are redacted before reaching AI models or indexes.

#### Phase 6 — Bug Intelligence & Patch Preview

- **Dependencies:** Phase 5.
- **Scope:** Ingestion of stack traces, logs, test failures, and metadata; retrieval from authorized code context; structured output separating **Observed evidence**, **Hypotheses** (ranked with supporting/contradicting evidence & verification steps), and **Suggested next step**; `patch_proposals` storing `baseCommitSha` and `unifiedDiff` as preview-only with explicit user approve/reject workflow and stale-commit detection (never auto-applied).
- **Acceptance Criteria:**
  - Evidence and hypotheses are strictly separated.
  - Patch previews never auto-apply; stale `baseCommitSha` blocks apply and prompts regeneration/rebase.

---

### P1 Milestones (Gated on P0 Approval)

#### Phase 7 — Google Drive Document Integration

- **Dependencies:** Phase 6 + P0 Gate Approval.
- **Scope:** Google Drive OAuth, encrypted token storage, explicit file/folder selection for documents/logs/attachments, text extraction + secret redaction, strictly tagged as `document` (never returned as code source).

#### Phase 8 — Antigravity Context Handoff (Bridge)

- **Dependencies:** Phase 6 + P0 Gate Approval.
- **Scope:** Export JSON/Markdown context bundles (`taskId`, project, repository, branch, `commitSha`, objective, bug report with evidence/hypotheses, file slices, constraints) and import/validate returned diffs (`baseCommitSha`, path validation) without auto-applying.

#### Phase 9 — Electron Desktop Shell & Python Local Agent

- **Dependencies:** Phase 8 + P0 Gate Approval.
- **Scope:** Electron desktop app (`apps/desktop`) sharing backend APIs; Python 3.13 Local Agent (`agents/local-agent`) using short-lived pairing codes, scoped expiring tokens, loopback-only binding (`127.0.0.1`), user-approved directory allowlists tied to authorized GitHub repos, explicit consent + preview for writes/commands/tests/installs, local + synced audit logs, and device revoke/unpair.

---

### P2 Milestones (Gated on P1 Approval)

#### Phase 10 — Virtual Lab Assistant, Advanced Collaboration & Multi-Agent

- **Dependencies:** Phase 9 + P1 Gate Approval.
- **Scope:** VM management assistant (official Kali download + checksum/signature verification guidance, NAT/isolated networking by default, snapshots before changes, host resource checks, user confirmation for create/delete), plus Socket.IO collaboration and advanced multi-agent workflows.
