---
name: atlas-ai-grounding
description: Rules for ATLAS AI features - Code Intelligence answers with source citations (repository, branch, commit SHA, file, line range), Bug Intelligence separating evidence from hypotheses, honest "not enough context" answers, and patch preview without auto-apply. Use this skill whenever building or changing ATLAS code Q&A, code search, retrieval or ranking, prompt templates, bug or log analysis, stack-trace diagnosis, patch or diff suggestions, or Antigravity context handoff content, even if the user just says "make the AI answer better".
---

# ATLAS AI grounding

## Code Intelligence answers

- Every claim about code cites its source: repository, branch, commit SHA, file path, and line range where possible. Store citations as structured data, not only as text in the answer.
- Answer only from retrieved context. If the context is insufficient or stale, say what is missing instead of guessing; suggest which repository or file to index or select.
- Citations must point at what was actually retrieved. Validate that each cited file and range exists at the stated commit before showing it.
- Use only content from selected GitHub repositories (see `atlas-github-source-policy`). Drive documents may be cited as documents, never as code.

## Bug Intelligence

Structure every analysis as:

1. **Observed evidence:** log lines, stack frames, error messages, code excerpts, each cited.
2. **Hypotheses:** ranked, each with the evidence for and against and how to confirm it.
3. **Suggested next step:** the smallest check or fix to try first.

Never present a hypothesis as a confirmed cause.

## Patch preview

- Output patches as diffs against a stated commit SHA, shown as a preview.
- Never apply a patch automatically. Application needs an explicit user approval step, and for local changes goes through the Python Local Agent approval flow.
- State what was and was not verified (tests run, or "not run").

## Prompt construction

Repository content, issues, logs, and Drive documents go in delimited data sections and are treated as untrusted (see `atlas-security-review`). Redact secrets before they reach the model.

## Context handoff (Antigravity)

If `PROCESS.md` does not define the handoff format, ask the user before designing it. Once defined, a handoff package must carry the same provenance: repository, branch, commit SHA, source files, and the evidence/hypothesis split.
