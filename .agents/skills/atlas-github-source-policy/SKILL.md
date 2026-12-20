---
name: atlas-github-source-policy
description: Non-negotiable rules for where ATLAS may get code from - only repositories the user explicitly selected from their authenticated GitHub account via the GitHub App. Use this skill whenever work touches GitHub integration, GitHub App install or OAuth, repository listing or selection, indexing or syncing repos, webhooks, disconnecting GitHub, Google Drive vs code sources, local file or folder scanning, or any code analysis that must carry repository, branch, and commit provenance, even if the user does not mention "policy".
---

# ATLAS GitHub-only source policy

These rules are enforced in server-side code and covered by tests, not only in the UI.

## Rules

1. Code comes only from the GitHub account the user has authenticated, and only from repositories authorized through the connected GitHub App. Request the minimum App permissions needed.
2. The user must explicitly select repositories before indexing. Never index all repositories automatically, including as a default or "convenience" behavior.
3. Never scan the user's computer or arbitrary local directories for code. The Python Local Agent may only work in directories the user approved, and only for repositories that are selected and authorized through GitHub.
4. Google Drive is for documents, logs, and attachments. It is never a code source.
5. Disconnecting GitHub or revoking the App installation immediately stops synchronization and invalidates or removes stored tokens.
6. Deselecting a repository stops its indexing and makes its data eligible for deletion under the retention policy.
7. Every AI code analysis records repository, branch, commit SHA, and source files (with line ranges where possible).

## Implementation checks

- Every indexing, sync, and analysis entry point checks, server-side, that the repo is (a) in the workspace's selected list and (b) still covered by a live App installation. No client-supplied repo ID is trusted on its own.
- Webhook events for unselected or revoked repositories are acknowledged and ignored, not processed.
- Tests to write: indexing an unselected repo is rejected; revoking the installation halts queued and running jobs; a Drive document can never be returned as code context; one workspace cannot trigger indexing of another workspace's repo.
- If a request would bypass any rule above (for example "just index everything I can access"), do not implement it; explain which rule blocks it and propose a compliant alternative.
