---
name: atlas-dev-workflow
description: Workflow rules for building ATLAS (AI Developer Workspace) milestone by milestone - read-only Phase 0 inspection, implementation planning, per-task checklist, honest verification, milestone reports, P0/P1/P2 gates, and safe cleanup. Use this skill whenever the user asks to start, continue, plan, implement, test, review, or report on any ATLAS task, phase, or milestone, mentions PROCESS.md, "Phase 0", "P0/P1/P2", "milestone report", or asks to clean up files in the ATLAS repo, even if they do not say "workflow".
---

# ATLAS development workflow

`PROCESS.md` is the project's development policy (stack, queue limits, report template). If it conflicts with the master prompt, the stricter rule wins and the conflict is reported to the user. If `PROCESS.md` is missing something needed (stack, limits, template), propose a draft and wait for approval. Never invent it.

## Phase 0: read-only inspection

Do not create, modify, or delete any repository file. Then:

1. Read all of `PROCESS.md`, `README.md`, package manifests, config files, and the project structure.
2. Check Git status (branch, uncommitted changes, recent commits).
3. Decide whether the repo is greenfield or has existing code; list what already exists so nothing is duplicated.
4. Run baseline checks (lint, typecheck, tests, build) only if they write nothing outside ignored or temp paths. Report results as they are; fix nothing.
5. Give an implementation plan in chat, not as a file: phases, dependencies, acceptance criteria, exact files per milestone, risks, assumptions, open questions.
6. Stop and wait for approval.

## Per-task checklist

One coherent milestone at a time. Never generate the whole app in one batch.

1. State the objective and acceptance criteria.
2. List exact files to CREATE / MODIFY / DELETE, with a reason for each.
3. Implement.
4. Add tests (unit, integration, and authorization/tenant-isolation tests where relevant).
5. Run lint, typecheck, tests, and build where applicable.
6. Review security and authorization (see `atlas-security-review`).
7. Update `PROCESS.md` and docs if architecture or procedure changed.
8. Write the milestone report, then stop and wait for the next instruction.

## Honesty rules

- No empty placeholder files.
- Never silently skip, disable, or weaken failing tests; report them.
- Claim a feature works only if it is implemented and verified; say how it was verified.
- Mocks and fixtures are allowed in tests only, clearly labeled. Product code has no fake integrations or simulated success.
- If something cannot be verified here (for example real GitHub App credentials), say so and say what remains.
- Ask the user when a decision is ambiguous or high impact (architecture, data model, third-party services, credentials). If a term such as "Antigravity context handoff" or "Virtual Lab" is not defined in `PROCESS.md`, ask; do not guess.

## Priority gates

- P0: monorepo foundation, auth and workspaces, GitHub integration, explicit repo selection, queue and indexing, Code Intelligence, cited AI answers, Bug Intelligence, patch preview.
- P1: Google Drive documents, Electron desktop, Python Local Agent, Antigravity context handoff.
- P2: Virtual Lab, advanced collaboration, advanced multi-agent.

Do not start P1 until P0 acceptance criteria are verified and the user approves. Same for P1 to P2.

## Cleanup and destructive operations

Never delete source, config, migrations, lockfiles, user files, credentials, databases, backups, or docs just because testing finished. A temporary artifact may be removed only if the current task created it, its exact path is known (no broad globs), it is no longer needed, and it is not user data. Anything else destructive (dropping or resetting a DB, force-push, rewriting history, uninstalling dependencies) needs explicit approval first. List every deleted file with its reason in the report.

## Milestone report

Use the template in `PROCESS.md`. If none exists, use:

1. Objective and whether it was met
2. Files created / modified / deleted, with reasons
3. Commands run and their actual results
4. Security and authorization review: what was checked, findings
5. Known issues and anything not verified
6. Docs updated
7. Proposed next milestone

Code, comments, and docs are in English. Report to the user in Vietnamese unless they ask otherwise.
