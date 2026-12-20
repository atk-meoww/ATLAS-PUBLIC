-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" DATETIME NOT NULL,
    "revoked_at" DATETIME,
    "user_agent" TEXT,
    "ip_address" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "workspaces" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "workspace_members" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'DEVELOPER',
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "workspace_members_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "workspace_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "projects" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "projects_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT,
    "actor_user_id" TEXT,
    "action" TEXT NOT NULL,
    "resource_type" TEXT NOT NULL,
    "resource_id" TEXT,
    "metadata" JSONB,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "audit_logs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "audit_logs_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "integrations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'GITHUB',
    "provider_account_id" TEXT NOT NULL,
    "provider_login" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "scopes" JSONB NOT NULL DEFAULT [],
    "encrypted_access_token" TEXT,
    "encrypted_refresh_token" TEXT,
    "key_version" TEXT NOT NULL,
    "token_expires_at" DATETIME,
    "refresh_token_expires_at" DATETIME,
    "connected_by_user_id" TEXT,
    "disconnected_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "integrations_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "integrations_connected_by_user_id_fkey" FOREIGN KEY ("connected_by_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "github_installations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "integration_id" TEXT NOT NULL,
    "installation_id" TEXT NOT NULL,
    "account_login" TEXT NOT NULL,
    "account_type" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "permissions" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "encrypted_token" TEXT,
    "token_expires_at" DATETIME,
    "key_version" TEXT,
    "suspended_at" DATETIME,
    "revoked_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "github_installations_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "github_installations_integration_id_fkey" FOREIGN KEY ("integration_id") REFERENCES "integrations" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "github_repositories" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "installation_id" TEXT NOT NULL,
    "github_repo_id" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "default_branch" TEXT NOT NULL,
    "is_private" BOOLEAN NOT NULL DEFAULT true,
    "selected" BOOLEAN NOT NULL DEFAULT false,
    "selected_by_user_id" TEXT,
    "selected_at" DATETIME,
    "deselected_at" DATETIME,
    "retention_delete_after" DATETIME,
    "last_known_commit_sha" TEXT,
    "last_indexed_commit_sha" TEXT,
    "last_synced_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "github_repositories_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "github_repositories_installation_id_fkey" FOREIGN KEY ("installation_id") REFERENCES "github_installations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "github_repositories_selected_by_user_id_fkey" FOREIGN KEY ("selected_by_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "repository_sync_policies" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'MANUAL',
    "schedule_cron" TEXT,
    "auto_sync_on_webhook" BOOLEAN NOT NULL DEFAULT false,
    "updated_by_user_id" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "repository_sync_policies_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "repository_sync_policies_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "repository_sync_policies_updated_by_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "webhook_deliveries" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "delivery_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'GITHUB',
    "event_type" TEXT NOT NULL,
    "installation_external_id" TEXT,
    "repository_external_id" TEXT,
    "signature_valid" BOOLEAN NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "received_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "sync_runs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "installation_id" TEXT NOT NULL,
    "trigger" TEXT NOT NULL DEFAULT 'MANUAL',
    "target_branch" TEXT NOT NULL,
    "base_commit_sha" TEXT,
    "target_commit_sha" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "is_full_fallback" BOOLEAN NOT NULL DEFAULT false,
    "files_processed" INTEGER NOT NULL DEFAULT 0,
    "files_skipped" INTEGER NOT NULL DEFAULT 0,
    "bytes_processed" INTEGER NOT NULL DEFAULT 0,
    "error_code" TEXT,
    "error_message" TEXT,
    "started_at" DATETIME,
    "completed_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "sync_runs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "sync_runs_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "sync_runs_installation_id_fkey" FOREIGN KEY ("installation_id") REFERENCES "github_installations" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "indexing_jobs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "repository_id" TEXT,
    "sync_run_id" TEXT,
    "bug_report_id" TEXT,
    "drive_item_id" TEXT,
    "job_type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "commit_sha" TEXT,
    "branch" TEXT,
    "idempotency_key" TEXT NOT NULL,
    "dispatch_generation" INTEGER NOT NULL DEFAULT 0,
    "bullmq_job_id" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 4,
    "pause_requested" BOOLEAN NOT NULL DEFAULT false,
    "cancel_requested" BOOLEAN NOT NULL DEFAULT false,
    "lease_owner" TEXT,
    "lease_expires_at" DATETIME,
    "last_heartbeat_at" DATETIME,
    "next_retry_at" DATETIME,
    "error_code" TEXT,
    "error_message" TEXT,
    "is_permanent_failure" BOOLEAN NOT NULL DEFAULT false,
    "logs" JSONB,
    "queued_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" DATETIME,
    "completed_at" DATETIME,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "indexing_jobs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "indexing_jobs_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "indexing_jobs_sync_run_id_fkey" FOREIGN KEY ("sync_run_id") REFERENCES "sync_runs" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "indexing_jobs_bug_report_id_fkey" FOREIGN KEY ("bug_report_id") REFERENCES "bug_reports" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "indexing_jobs_drive_item_id_fkey" FOREIGN KEY ("drive_item_id") REFERENCES "drive_items" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "code_files" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "source_type" TEXT NOT NULL DEFAULT 'GITHUB_CODE',
    "branch" TEXT NOT NULL,
    "commit_sha" TEXT NOT NULL,
    "file_path" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "language" TEXT,
    "byte_size" INTEGER NOT NULL,
    "line_count" INTEGER NOT NULL,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,
    "indexed_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "code_files_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "code_files_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "code_chunks" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "code_file_id" TEXT NOT NULL,
    "source_type" TEXT NOT NULL DEFAULT 'GITHUB_CODE',
    "branch" TEXT NOT NULL,
    "commit_sha" TEXT NOT NULL,
    "file_path" TEXT NOT NULL,
    "chunk_index" INTEGER NOT NULL,
    "start_line" INTEGER NOT NULL,
    "end_line" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "symbols" JSONB NOT NULL DEFAULT [],
    "imports" JSONB NOT NULL DEFAULT [],
    "references" JSONB NOT NULL DEFAULT [],
    "index_version" TEXT NOT NULL,
    "embedding_model" TEXT,
    "embedding_dimension" INTEGER,
    "embedding" BLOB,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "code_chunks_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "code_chunks_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "code_chunks_code_file_id_fkey" FOREIGN KEY ("code_file_id") REFERENCES "code_files" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "conversations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "repository_id" TEXT,
    "title" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "conversations_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "conversations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "conversations_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "messages" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "conversation_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "citations" JSONB,
    "insufficient_context" BOOLEAN NOT NULL DEFAULT false,
    "stale_context_warning" TEXT,
    "model" TEXT,
    "index_version" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "messages_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "bug_reports" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "repository_id" TEXT,
    "created_by_user_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "stack_trace" TEXT,
    "logs" TEXT,
    "test_failure_output" TEXT,
    "metadata" JSONB,
    "severity" TEXT NOT NULL DEFAULT 'MEDIUM',
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "base_commit_sha" TEXT,
    "observed_evidence" JSONB,
    "suggested_next_step" TEXT,
    "insufficient_context" BOOLEAN NOT NULL DEFAULT false,
    "stale_context_warning" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "bug_reports_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bug_reports_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "bug_reports_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "bug_findings" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "bug_report_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "hypothesis" TEXT NOT NULL,
    "confidence" REAL NOT NULL,
    "supporting_evidence" JSONB NOT NULL,
    "contradicting_evidence" JSONB NOT NULL,
    "verification_step" TEXT NOT NULL,
    "citations" JSONB NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "bug_findings_bug_report_id_fkey" FOREIGN KEY ("bug_report_id") REFERENCES "bug_reports" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bug_findings_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "patch_proposals" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "bug_report_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "base_commit_sha" TEXT NOT NULL,
    "target_branch" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "unified_diff" TEXT NOT NULL,
    "affected_files" JSONB NOT NULL DEFAULT [],
    "status" TEXT NOT NULL DEFAULT 'PREVIEW',
    "verification_status" TEXT NOT NULL DEFAULT 'NOT_RUN',
    "verification_notes" TEXT,
    "reviewed_by_user_id" TEXT,
    "reviewed_at" DATETIME,
    "review_comment" TEXT,
    "superseded_by_id" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "patch_proposals_bug_report_id_fkey" FOREIGN KEY ("bug_report_id") REFERENCES "bug_reports" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "patch_proposals_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "patch_proposals_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "patch_proposals_reviewed_by_user_id_fkey" FOREIGN KEY ("reviewed_by_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "drive_items" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "integration_id" TEXT NOT NULL,
    "external_file_id" TEXT NOT NULL,
    "parent_external_id" TEXT,
    "name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'FILE',
    "source_tag" TEXT NOT NULL DEFAULT 'document',
    "web_view_link" TEXT,
    "modified_time" DATETIME,
    "md5_checksum" TEXT,
    "size_bytes" INTEGER,
    "selected" BOOLEAN NOT NULL DEFAULT false,
    "selected_by_user_id" TEXT,
    "selected_at" DATETIME,
    "deselected_at" DATETIME,
    "sync_status" TEXT NOT NULL DEFAULT 'PENDING',
    "content_hash" TEXT,
    "extracted_text_preview" TEXT,
    "error_message" TEXT,
    "last_synced_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "drive_items_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "drive_items_integration_id_fkey" FOREIGN KEY ("integration_id") REFERENCES "integrations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "drive_items_selected_by_user_id_fkey" FOREIGN KEY ("selected_by_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "drive_document_chunks" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "drive_item_id" TEXT NOT NULL,
    "source_tag" TEXT NOT NULL DEFAULT 'document',
    "chunk_index" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "byte_size" INTEGER NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "drive_document_chunks_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "drive_document_chunks_drive_item_id_fkey" FOREIGN KEY ("drive_item_id") REFERENCES "drive_items" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "handoff_bundles" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "project_id" TEXT,
    "repository_id" TEXT NOT NULL,
    "bug_report_id" TEXT,
    "created_by_user_id" TEXT NOT NULL,
    "bundle_version" TEXT NOT NULL DEFAULT '1.0',
    "task_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "objective" TEXT NOT NULL,
    "branch" TEXT NOT NULL,
    "base_commit_sha" TEXT NOT NULL,
    "bundle_json" JSONB NOT NULL,
    "bundle_markdown" TEXT NOT NULL,
    "constraints" JSONB NOT NULL DEFAULT [],
    "status" TEXT NOT NULL DEFAULT 'EXPORTED',
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "handoff_bundles_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "handoff_bundles_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "handoff_bundles_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "handoff_bundles_bug_report_id_fkey" FOREIGN KEY ("bug_report_id") REFERENCES "bug_reports" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "handoff_bundles_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "handoff_import_reviews" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "handoff_bundle_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "imported_by_user_id" TEXT NOT NULL,
    "reported_base_commit_sha" TEXT NOT NULL,
    "current_repo_commit_sha" TEXT,
    "is_stale_commit" BOOLEAN NOT NULL DEFAULT false,
    "summary" TEXT NOT NULL,
    "report_notes" TEXT,
    "unified_diff" TEXT NOT NULL,
    "affected_files" JSONB NOT NULL DEFAULT [],
    "status" TEXT NOT NULL DEFAULT 'PREVIEW',
    "verification_status" TEXT NOT NULL DEFAULT 'NOT_RUN',
    "verification_notes" TEXT,
    "reviewed_by_user_id" TEXT,
    "reviewed_at" DATETIME,
    "review_comment" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "handoff_import_reviews_handoff_bundle_id_fkey" FOREIGN KEY ("handoff_bundle_id") REFERENCES "handoff_bundles" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "handoff_import_reviews_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "handoff_import_reviews_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "handoff_import_reviews_imported_by_user_id_fkey" FOREIGN KEY ("imported_by_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "handoff_import_reviews_reviewed_by_user_id_fkey" FOREIGN KEY ("reviewed_by_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "local_devices" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "paired_by_user_id" TEXT NOT NULL,
    "device_name" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "agent_version" TEXT NOT NULL,
    "loopback_port" INTEGER NOT NULL DEFAULT 4765,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "token_hash" TEXT,
    "token_prefix" TEXT,
    "token_expires_at" DATETIME,
    "capabilities" JSONB NOT NULL DEFAULT [],
    "last_seen_at" DATETIME,
    "revoked_at" DATETIME,
    "revoked_by_user_id" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "local_devices_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "local_devices_paired_by_user_id_fkey" FOREIGN KEY ("paired_by_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "local_devices_revoked_by_user_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "local_agent_pairings" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "created_by_user_id" TEXT NOT NULL,
    "device_name" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "capabilities" JSONB NOT NULL DEFAULT [],
    "expires_at" DATETIME NOT NULL,
    "consumed_at" DATETIME,
    "device_id" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "local_agent_pairings_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "local_agent_pairings_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "local_directory_allowlists" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "local_path" TEXT NOT NULL,
    "approved_by_user_id" TEXT NOT NULL,
    "revoked_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "local_directory_allowlists_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "local_directory_allowlists_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "local_devices" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "local_directory_allowlists_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "local_directory_allowlists_approved_by_user_id_fkey" FOREIGN KEY ("approved_by_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "local_agent_action_requests" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "requested_by_user_id" TEXT NOT NULL,
    "action_type" TEXT NOT NULL,
    "target_path" TEXT NOT NULL,
    "preview_title" TEXT NOT NULL,
    "preview_detail" TEXT NOT NULL,
    "preview_sha256" TEXT NOT NULL,
    "command_args" JSONB NOT NULL DEFAULT [],
    "write_content" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING_CONSENT',
    "consented_by_user_id" TEXT,
    "consented_at" DATETIME,
    "consent_token_hash" TEXT,
    "expires_at" DATETIME NOT NULL,
    "executed_at" DATETIME,
    "execution_exit_code" INTEGER,
    "execution_summary" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "local_agent_action_requests_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "local_agent_action_requests_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "local_devices" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "local_agent_action_requests_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "local_agent_action_requests_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "local_agent_action_requests_consented_by_user_id_fkey" FOREIGN KEY ("consented_by_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "virtual_lab_vm_plans" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "created_by_user_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "vm_name" TEXT NOT NULL,
    "guest_os" TEXT NOT NULL,
    "cpu_count" INTEGER NOT NULL,
    "memory_mb" INTEGER NOT NULL,
    "disk_gb" INTEGER NOT NULL,
    "network_mode" TEXT NOT NULL DEFAULT 'NAT',
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "bridged_warning_accepted" BOOLEAN NOT NULL DEFAULT false,
    "bridged_confirmed_by_user_id" TEXT,
    "bridged_confirmed_at" DATETIME,
    "last_hypervisor_check_at" DATETIME,
    "notes" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "virtual_lab_vm_plans_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "virtual_lab_vm_plans_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "virtual_lab_vm_plans_bridged_confirmed_by_user_id_fkey" FOREIGN KEY ("bridged_confirmed_by_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "virtual_lab_snapshots" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "snapshot_name" TEXT NOT NULL,
    "description" TEXT,
    "created_by_user_id" TEXT NOT NULL,
    "action_request_id" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "virtual_lab_snapshots_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "virtual_lab_snapshots_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "virtual_lab_vm_plans" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "virtual_lab_snapshots_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "virtual_lab_action_requests" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "requested_by_user_id" TEXT NOT NULL,
    "action_type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING_CONSENT',
    "command_args" JSONB NOT NULL DEFAULT [],
    "preview_text" TEXT NOT NULL,
    "preview_sha256" TEXT NOT NULL,
    "consent_token_hash" TEXT,
    "consent_expires_at" DATETIME,
    "decided_by_user_id" TEXT,
    "decided_at" DATETIME,
    "decision_reason" TEXT,
    "executed_at" DATETIME,
    "exit_code" INTEGER,
    "stdout" TEXT,
    "stderr" TEXT,
    "error_message" TEXT,
    "snapshot_id" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "virtual_lab_action_requests_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "virtual_lab_action_requests_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "virtual_lab_vm_plans" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "virtual_lab_action_requests_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "local_devices" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "virtual_lab_action_requests_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "virtual_lab_action_requests_decided_by_user_id_fkey" FOREIGN KEY ("decided_by_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "collaboration_comments" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "target_type" TEXT NOT NULL,
    "bug_report_id" TEXT,
    "patch_proposal_id" TEXT,
    "parent_comment_id" TEXT,
    "author_user_id" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "mentioned_user_ids" JSONB NOT NULL DEFAULT [],
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "collaboration_comments_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "collaboration_comments_bug_report_id_fkey" FOREIGN KEY ("bug_report_id") REFERENCES "bug_reports" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "collaboration_comments_patch_proposal_id_fkey" FOREIGN KEY ("patch_proposal_id") REFERENCES "patch_proposals" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "collaboration_comments_parent_comment_id_fkey" FOREIGN KEY ("parent_comment_id") REFERENCES "collaboration_comments" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "collaboration_comments_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "collaboration_comments_target_check" CHECK ((("target_type" = 'BUG_REPORT' AND "bug_report_id" IS NOT NULL AND "patch_proposal_id" IS NULL) OR ("target_type" = 'PATCH_PROPOSAL' AND "patch_proposal_id" IS NOT NULL AND "bug_report_id" IS NULL)))
);

-- CreateTable
CREATE TABLE "workspace_notifications" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "recipient_user_id" TEXT NOT NULL,
    "actor_user_id" TEXT,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "resource_type" TEXT NOT NULL,
    "resource_id" TEXT NOT NULL,
    "comment_id" TEXT,
    "read_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "workspace_notifications_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "workspace_notifications_recipient_user_id_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "workspace_notifications_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "workspace_notifications_comment_id_fkey" FOREIGN KEY ("comment_id") REFERENCES "collaboration_comments" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "bug_analysis_stage_traces" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workspace_id" TEXT NOT NULL,
    "bug_report_id" TEXT NOT NULL,
    "indexing_job_id" TEXT,
    "run_id" TEXT NOT NULL,
    "stage_order" INTEGER NOT NULL,
    "stage_name" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "model" TEXT,
    "prompt_tokens" INTEGER,
    "completion_tokens" INTEGER,
    "duration_ms" INTEGER NOT NULL,
    "input_summary" JSONB NOT NULL,
    "output_summary" JSONB NOT NULL,
    "validation_warnings" JSONB NOT NULL DEFAULT [],
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "bug_analysis_stage_traces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bug_analysis_stage_traces_bug_report_id_fkey" FOREIGN KEY ("bug_report_id") REFERENCES "bug_reports" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bug_analysis_stage_traces_indexing_job_id_fkey" FOREIGN KEY ("indexing_job_id") REFERENCES "indexing_jobs" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_token_hash_key" ON "sessions"("token_hash");

-- CreateIndex
CREATE INDEX "sessions_user_id_expires_at_idx" ON "sessions"("user_id", "expires_at");

-- CreateIndex
CREATE INDEX "sessions_expires_at_idx" ON "sessions"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "workspaces_slug_key" ON "workspaces"("slug");

-- CreateIndex
CREATE INDEX "workspace_members_user_id_idx" ON "workspace_members"("user_id");

-- CreateIndex
CREATE INDEX "workspace_members_workspace_id_role_idx" ON "workspace_members"("workspace_id", "role");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_members_workspace_id_user_id_key" ON "workspace_members"("workspace_id", "user_id");

-- CreateIndex
CREATE INDEX "projects_workspace_id_created_at_idx" ON "projects"("workspace_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "projects_workspace_id_slug_key" ON "projects"("workspace_id", "slug");

-- CreateIndex
CREATE INDEX "audit_logs_workspace_id_created_at_idx" ON "audit_logs"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_actor_user_id_created_at_idx" ON "audit_logs"("actor_user_id", "created_at");

-- CreateIndex
CREATE INDEX "integrations_workspace_id_status_idx" ON "integrations"("workspace_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "integrations_workspace_id_provider_provider_account_id_key" ON "integrations"("workspace_id", "provider", "provider_account_id");

-- CreateIndex
CREATE INDEX "github_installations_installation_id_status_idx" ON "github_installations"("installation_id", "status");

-- CreateIndex
CREATE INDEX "github_installations_workspace_id_status_idx" ON "github_installations"("workspace_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "github_installations_workspace_id_installation_id_key" ON "github_installations"("workspace_id", "installation_id");

-- CreateIndex
CREATE INDEX "github_repositories_workspace_id_selected_idx" ON "github_repositories"("workspace_id", "selected");

-- CreateIndex
CREATE INDEX "github_repositories_installation_id_selected_idx" ON "github_repositories"("installation_id", "selected");

-- CreateIndex
CREATE INDEX "github_repositories_github_repo_id_idx" ON "github_repositories"("github_repo_id");

-- CreateIndex
CREATE UNIQUE INDEX "github_repositories_workspace_id_github_repo_id_key" ON "github_repositories"("workspace_id", "github_repo_id");

-- CreateIndex
CREATE UNIQUE INDEX "repository_sync_policies_repository_id_key" ON "repository_sync_policies"("repository_id");

-- CreateIndex
CREATE INDEX "repository_sync_policies_workspace_id_mode_idx" ON "repository_sync_policies"("workspace_id", "mode");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_deliveries_delivery_id_key" ON "webhook_deliveries"("delivery_id");

-- CreateIndex
CREATE INDEX "webhook_deliveries_received_at_idx" ON "webhook_deliveries"("received_at");

-- CreateIndex
CREATE INDEX "sync_runs_workspace_id_status_created_at_idx" ON "sync_runs"("workspace_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "sync_runs_repository_id_created_at_idx" ON "sync_runs"("repository_id", "created_at");

-- CreateIndex
CREATE INDEX "indexing_jobs_workspace_id_status_queued_at_idx" ON "indexing_jobs"("workspace_id", "status", "queued_at");

-- CreateIndex
CREATE INDEX "indexing_jobs_repository_id_status_idx" ON "indexing_jobs"("repository_id", "status");

-- CreateIndex
CREATE INDEX "indexing_jobs_bug_report_id_status_idx" ON "indexing_jobs"("bug_report_id", "status");

-- CreateIndex
CREATE INDEX "indexing_jobs_drive_item_id_status_idx" ON "indexing_jobs"("drive_item_id", "status");

-- CreateIndex
CREATE INDEX "indexing_jobs_idempotency_key_idx" ON "indexing_jobs"("idempotency_key");

-- CreatePartialUniqueIndex: At most one active job (QUEUED, PROCESSING, PAUSED) per idempotency_key
CREATE UNIQUE INDEX "indexing_jobs_active_idempotency_key" ON "indexing_jobs"("idempotency_key") WHERE "status" IN ('QUEUED', 'PROCESSING', 'PAUSED');

-- CreateIndex
CREATE INDEX "code_files_workspace_id_repository_id_is_deleted_idx" ON "code_files"("workspace_id", "repository_id", "is_deleted");

-- CreateIndex
CREATE INDEX "code_files_workspace_id_source_type_idx" ON "code_files"("workspace_id", "source_type");

-- CreateIndex
CREATE UNIQUE INDEX "code_files_workspace_id_repository_id_file_path_key" ON "code_files"("workspace_id", "repository_id", "file_path");

-- CreateIndex
CREATE INDEX "code_chunks_workspace_id_repository_id_file_path_idx" ON "code_chunks"("workspace_id", "repository_id", "file_path");

-- CreateIndex
CREATE INDEX "code_chunks_workspace_id_source_type_commit_sha_idx" ON "code_chunks"("workspace_id", "source_type", "commit_sha");

-- CreateIndex
CREATE UNIQUE INDEX "code_chunks_code_file_id_chunk_index_index_version_key" ON "code_chunks"("code_file_id", "chunk_index", "index_version");

-- CreateIndex
CREATE INDEX "conversations_workspace_id_created_at_idx" ON "conversations"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "conversations_workspace_id_user_id_idx" ON "conversations"("workspace_id", "user_id");

-- CreateIndex
CREATE INDEX "messages_conversation_id_created_at_idx" ON "messages"("conversation_id", "created_at");

-- CreateIndex
CREATE INDEX "messages_workspace_id_created_at_idx" ON "messages"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "bug_reports_workspace_id_created_at_idx" ON "bug_reports"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "bug_reports_repository_id_created_at_idx" ON "bug_reports"("repository_id", "created_at");

-- CreateIndex
CREATE INDEX "bug_findings_bug_report_id_rank_idx" ON "bug_findings"("bug_report_id", "rank");

-- CreateIndex
CREATE INDEX "bug_findings_workspace_id_idx" ON "bug_findings"("workspace_id");

-- CreateIndex
CREATE INDEX "patch_proposals_bug_report_id_created_at_idx" ON "patch_proposals"("bug_report_id", "created_at");

-- CreateIndex
CREATE INDEX "patch_proposals_workspace_id_status_idx" ON "patch_proposals"("workspace_id", "status");

-- CreateIndex
CREATE INDEX "patch_proposals_repository_id_base_commit_sha_idx" ON "patch_proposals"("repository_id", "base_commit_sha");

-- CreateIndex
CREATE INDEX "drive_items_workspace_id_selected_idx" ON "drive_items"("workspace_id", "selected");

-- CreateIndex
CREATE INDEX "drive_items_integration_id_selected_idx" ON "drive_items"("integration_id", "selected");

-- CreateIndex
CREATE INDEX "drive_items_workspace_id_sync_status_idx" ON "drive_items"("workspace_id", "sync_status");

-- CreateIndex
CREATE UNIQUE INDEX "drive_items_workspace_id_external_file_id_key" ON "drive_items"("workspace_id", "external_file_id");

-- CreateIndex
CREATE INDEX "drive_document_chunks_workspace_id_drive_item_id_idx" ON "drive_document_chunks"("workspace_id", "drive_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "drive_document_chunks_drive_item_id_chunk_index_key" ON "drive_document_chunks"("drive_item_id", "chunk_index");

-- CreateIndex
CREATE INDEX "handoff_bundles_workspace_id_created_at_idx" ON "handoff_bundles"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "handoff_bundles_repository_id_created_at_idx" ON "handoff_bundles"("repository_id", "created_at");

-- CreateIndex
CREATE INDEX "handoff_bundles_bug_report_id_idx" ON "handoff_bundles"("bug_report_id");

-- CreateIndex
CREATE INDEX "handoff_import_reviews_handoff_bundle_id_created_at_idx" ON "handoff_import_reviews"("handoff_bundle_id", "created_at");

-- CreateIndex
CREATE INDEX "handoff_import_reviews_workspace_id_status_idx" ON "handoff_import_reviews"("workspace_id", "status");

-- CreateIndex
CREATE INDEX "handoff_import_reviews_repository_id_reported_base_commit_sha_idx" ON "handoff_import_reviews"("repository_id", "reported_base_commit_sha");

-- CreateIndex
CREATE UNIQUE INDEX "local_devices_token_hash_key" ON "local_devices"("token_hash");

-- CreateIndex
CREATE INDEX "local_devices_workspace_id_status_idx" ON "local_devices"("workspace_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "local_agent_pairings_code_hash_key" ON "local_agent_pairings"("code_hash");

-- CreateIndex
CREATE INDEX "local_agent_pairings_workspace_id_expires_at_idx" ON "local_agent_pairings"("workspace_id", "expires_at");

-- CreateIndex
CREATE INDEX "local_directory_allowlists_workspace_id_device_id_idx" ON "local_directory_allowlists"("workspace_id", "device_id");

-- CreateIndex
CREATE INDEX "local_directory_allowlists_repository_id_idx" ON "local_directory_allowlists"("repository_id");

-- CreateIndex
CREATE UNIQUE INDEX "local_directory_allowlists_device_id_local_path_key" ON "local_directory_allowlists"("device_id", "local_path");

-- CreateIndex
CREATE UNIQUE INDEX "local_agent_action_requests_consent_token_hash_key" ON "local_agent_action_requests"("consent_token_hash");

-- CreateIndex
CREATE INDEX "local_agent_action_requests_workspace_id_device_id_status_idx" ON "local_agent_action_requests"("workspace_id", "device_id", "status");

-- CreateIndex
CREATE INDEX "local_agent_action_requests_device_id_expires_at_idx" ON "local_agent_action_requests"("device_id", "expires_at");

-- CreateIndex
CREATE INDEX "virtual_lab_vm_plans_workspace_id_status_created_at_idx" ON "virtual_lab_vm_plans"("workspace_id", "status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "virtual_lab_vm_plans_workspace_id_vm_name_key" ON "virtual_lab_vm_plans"("workspace_id", "vm_name");

-- CreateIndex
CREATE INDEX "virtual_lab_snapshots_workspace_id_plan_id_created_at_idx" ON "virtual_lab_snapshots"("workspace_id", "plan_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "virtual_lab_snapshots_plan_id_snapshot_name_key" ON "virtual_lab_snapshots"("plan_id", "snapshot_name");

-- CreateIndex
CREATE UNIQUE INDEX "virtual_lab_action_requests_consent_token_hash_key" ON "virtual_lab_action_requests"("consent_token_hash");

-- CreateIndex
CREATE INDEX "virtual_lab_action_requests_workspace_id_plan_id_created_at_idx" ON "virtual_lab_action_requests"("workspace_id", "plan_id", "created_at");

-- CreateIndex
CREATE INDEX "virtual_lab_action_requests_workspace_id_device_id_status_idx" ON "virtual_lab_action_requests"("workspace_id", "device_id", "status");

-- CreateIndex
CREATE INDEX "virtual_lab_action_requests_device_id_consent_expires_at_idx" ON "virtual_lab_action_requests"("device_id", "consent_expires_at");

-- CreateIndex
CREATE INDEX "collaboration_comments_workspace_id_bug_report_id_created_at_idx" ON "collaboration_comments"("workspace_id", "bug_report_id", "created_at");

-- CreateIndex
CREATE INDEX "collaboration_comments_workspace_id_patch_proposal_id_created_at_idx" ON "collaboration_comments"("workspace_id", "patch_proposal_id", "created_at");

-- CreateIndex
CREATE INDEX "collaboration_comments_parent_comment_id_created_at_idx" ON "collaboration_comments"("parent_comment_id", "created_at");

-- CreateIndex
CREATE INDEX "workspace_notifications_workspace_id_recipient_user_id_read_at_created_at_idx" ON "workspace_notifications"("workspace_id", "recipient_user_id", "read_at", "created_at");

-- CreateIndex
CREATE INDEX "workspace_notifications_recipient_user_id_created_at_idx" ON "workspace_notifications"("recipient_user_id", "created_at");

-- CreateIndex
CREATE INDEX "bug_analysis_stage_traces_workspace_id_bug_report_id_created_at_idx" ON "bug_analysis_stage_traces"("workspace_id", "bug_report_id", "created_at");

-- CreateIndex
CREATE INDEX "bug_analysis_stage_traces_bug_report_id_run_id_stage_order_idx" ON "bug_analysis_stage_traces"("bug_report_id", "run_id", "stage_order");

-- CreateIndex
CREATE INDEX "bug_analysis_stage_traces_indexing_job_id_idx" ON "bug_analysis_stage_traces"("indexing_job_id");

-- CreateVirtualTable: Standalone SQLite FTS5 lexical search index for code_chunks
CREATE VIRTUAL TABLE "code_chunks_fts" USING fts5(
  "chunk_id" UNINDEXED,
  "workspace_id" UNINDEXED,
  "repository_id" UNINDEXED,
  "file_path",
  "symbols",
  "imports",
  "references_text",
  "content",
  tokenize='unicode61 tokenchars ''_'''
);

CREATE TRIGGER "code_chunks_fts_ai" AFTER INSERT ON "code_chunks" BEGIN
  INSERT INTO "code_chunks_fts"("chunk_id", "workspace_id", "repository_id", "file_path", "symbols", "imports", "references_text", "content")
  VALUES (new."id", new."workspace_id", new."repository_id", new."file_path", COALESCE(json(new."symbols"), '[]'), COALESCE(json(new."imports"), '[]'), COALESCE(json(new."references"), '[]'), new."content");
END;

CREATE TRIGGER "code_chunks_fts_ad" AFTER DELETE ON "code_chunks" BEGIN
  DELETE FROM "code_chunks_fts" WHERE "chunk_id" = old."id";
END;

CREATE TRIGGER "code_chunks_fts_au" AFTER UPDATE OF "workspace_id", "repository_id", "file_path", "symbols", "imports", "references", "content" ON "code_chunks" BEGIN
  DELETE FROM "code_chunks_fts" WHERE "chunk_id" = old."id";
  INSERT INTO "code_chunks_fts"("chunk_id", "workspace_id", "repository_id", "file_path", "symbols", "imports", "references_text", "content")
  VALUES (new."id", new."workspace_id", new."repository_id", new."file_path", COALESCE(json(new."symbols"), '[]'), COALESCE(json(new."imports"), '[]'), COALESCE(json(new."references"), '[]'), new."content");
END;

