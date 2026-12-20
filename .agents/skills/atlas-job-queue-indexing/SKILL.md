---
name: atlas-job-queue-indexing
description: Requirements and patterns for ATLAS asynchronous background jobs - repository indexing and AI analysis with concurrency limits, rate limiting, retry with exponential backoff, job deduplication, incremental indexing, pause/resume/cancel, queue monitoring, and backpressure. Use this skill whenever designing or implementing ATLAS queues, workers, indexers, sync jobs, analysis jobs, job status or monitoring UI/API, or when someone mentions slow indexing, stuck jobs, retries, rate limits, or large repositories.
---

# ATLAS job queue and indexing

Take initial limits (concurrency, rate limits, retry counts, backoff) from `PROCESS.md`. If they are not defined, propose defaults in the plan and wait for approval. Make every limit configurable.

## Required capabilities

- **Async only:** indexing and AI analysis never run in the request path.
- **Concurrency limits:** global, per workspace, and per repository, so one tenant cannot starve others.
- **Rate limiting:** respect GitHub API limits and model-provider limits; honor `Retry-After` and rate-limit headers.
- **Retry with exponential backoff and jitter:** distinguish retryable errors (network, 5xx, rate limit) from permanent ones (auth revoked, repo deselected, not found), which fail without retry. Cap attempts and send exhausted jobs to a visible failed state.
- **Deduplication:** one active job per (workspace, repository, commit SHA, job type); a duplicate request attaches to the existing job.
- **Incremental indexing:** index only files changed between the last indexed commit and the new one; handle renames and deletions; fall back to a full index only when the baseline is missing, and say so in the job log.
- **Pause, resume, cancel:** jobs check cancellation at safe points, release resources, and leave the index consistent (no half-written state).
- **Queue monitoring:** expose depth, running, failed, retried, and age of oldest job per workspace, plus per-job status and error.
- **Backpressure:** when the queue is over its limit, reject or delay new work with a clear error instead of unbounded growth.

## Policy interaction

Before running, every job re-checks that the repository is still selected and the GitHub installation is still valid (see `atlas-github-source-policy`). A job for a revoked or deselected repository stops and records why.

## Tests to include

Duplicate enqueue returns the same job; cancel mid-run leaves a consistent index; permanent errors are not retried; backoff grows and is capped; one workspace at its limit does not block another; incremental run touches only changed files.
