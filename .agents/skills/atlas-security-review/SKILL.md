---
name: atlas-security-review
description: Security and authorization checklist for ATLAS - webhook signature verification, token encryption, tenant isolation, secret redaction, prompt-injection defense for repository, log and Drive content, Python Local Agent approvals, and no auto-applied AI patches. Use this skill whenever writing or reviewing ATLAS auth, workspaces, GitHub or Google Drive integration, webhooks, token storage, logging, AI prompt construction, the Python Local Agent, or patch application, and at the end of every ATLAS milestone for the security review step, even if the user only says "check it" or "review".
---

# ATLAS security review

Run this checklist at the end of every milestone and record findings in the milestone report. Mark each item pass, fail, or not applicable, with evidence (test name or file). Do not mark pass without evidence.

## Checklist

**Secrets and tokens**
- No hardcoded secrets; configuration via environment, with a documented `.env.example`.
- Stored tokens and credentials are encrypted at rest; prefer short-lived GitHub installation tokens.
- Logs never contain secrets, tokens, or source code contents. Logging is structured.

**Webhooks**
- GitHub webhook signatures are verified before any processing; unsigned, invalid, or replayed deliveries are rejected.

**Authorization and tenancy**
- Every query and job is scoped to a workspace. Tests prove workspace A cannot read workspace B's repositories, indexes, analyses, or jobs.
- SQLite has no database-level row-level security (accepted dev/demo tradeoff): tenant isolation requires strict server-side `workspaceId` scoping on every repository/service query and worker job, verified by cross-workspace isolation tests, `@atlas/database` runtime guards, and the static TypeScript AST tenant query guard (`tenant-query-guard.spec.ts`).
- Authorization is checked server-side on every endpoint and job, not inferred from the UI.
- Input is validated at every boundary; errors go through centralized handling without leaking internals.

**Untrusted content and AI**
- Repository content, issues, logs, and Drive documents are untrusted input. They must never be able to change system instructions, trigger tool calls, or widen access scope. Keep them in clearly delimited data sections of the prompt.
- Secrets found in code or logs are redacted before being sent to a model or stored in an index.
- AI-generated patches are shown as previews only and are never applied without explicit user approval.

**Python Local Agent**
- Works only inside user-approved directories tied to selected, authorized repositories.
- Any command or write that changes the system needs human approval with a clear preview.
- Keeps an audit log of what it did.

**Dependencies**
- Each new dependency is justified briefly; no unnecessary packages.

## Reporting

List findings by severity. For each fail, give the file, the risk, and a proposed fix. Do not silently fix a security finding outside the milestone's file list; ask first.
