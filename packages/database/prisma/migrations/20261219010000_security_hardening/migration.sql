-- H1: Enforce at most one active directory allowlist per (device_id, repository_id)
CREATE UNIQUE INDEX "local_directory_allowlists_active_device_repo_key"
  ON "local_directory_allowlists"("device_id", "repository_id")
  WHERE "revoked_at" IS NULL;

-- H1: Bind local agent action requests to the exact approved allowlist and canonical root
ALTER TABLE "local_agent_action_requests" ADD COLUMN "allowlist_id" TEXT;
ALTER TABLE "local_agent_action_requests" ADD COLUMN "approved_root" TEXT;
CREATE INDEX "local_agent_action_requests_allowlist_id_idx"
  ON "local_agent_action_requests"("allowlist_id");

-- M3: Store client-reported verification claim separately from authoritative verification_status
ALTER TABLE "handoff_import_reviews"
  ADD COLUMN "importer_reported_verification" TEXT NOT NULL DEFAULT 'NOT_RUN';
