# SQLite Backup, Restore, and Rollback Guide

## 1. Overview & Operational Constraints

ATLAS uses SQLite (`WAL` mode + `busy_timeout = 5000` + `foreign_keys = ON`) as its local/dev/demo relational store. Because SQLite is an embedded file database without database-level row-level security:

- **Single-writer model:** Only one write transaction executes at a time; concurrent writers wait up to `busy_timeout` and retry transient `SQLITE_BUSY` / `SQLITE_LOCKED` errors with bounded exponential backoff.
- **Shared host or shared volume only:** `apps/api`, `apps/worker`, and `prisma migrate deploy` must mount the exact same local filesystem path (e.g. `data/atlas.db` locally or the `atlas_sqlite_data` Docker volume at `/data/atlas.db`). **Never** place a WAL-mode SQLite database on network filesystems (NFS, SMB/CIFS, EFS) because WAL shared-memory locking (`-shm`) requires coherent local POSIX/OS file locks.
- **Tenancy enforcement:** Database-level row-level security is not available in SQLite; tenant isolation (`workspaceId` scoping) is enforced strictly in the API/Worker repository and service layers and verified by `@atlas/database` runtime guards and static AST query checks.

## 2. Backup Procedure

Never copy only the main `.db` file while active writers have uncheckpointed `-wal` frames—doing so produces an inconsistent or incomplete backup. Use one of the two safe procedures below.

### Option A: Quiesced WAL Checkpoint + File Copy (Recommended)

1. Stop or drain the API (`apps/api`) and Worker (`apps/worker`) processes so no active writers remain.
2. Checkpoint and truncate the write-ahead log into the main database file:
   ```sql
   PRAGMA wal_checkpoint(TRUNCATE);
   ```
   Verify the returned `(busy, log, checkpointed)` tuple has `busy = 0` and `log = checkpointed` (and the `-wal` file is `0` bytes or removed after closing connections).
3. Copy the `.db` file to a timestamped backup path:
   ```bash
   cp data/atlas.db backups/atlas-$(date +%Y%m%d-%H%M%S).db
   ```
4. Verify the backup file integrity before restarting writers:
   ```sql
   PRAGMA integrity_check;
   ```
5. Restart API and Worker services.

### Option B: SQLite Online Backup API (`.backup`)

If `sqlite3` CLI is available and writers must stay online:

```bash
sqlite3 data/atlas.db ".backup backups/atlas-$(date +%Y%m%d-%H%M%S).db"
sqlite3 backups/atlas-*.db "PRAGMA integrity_check;"
```

The `.backup` command uses SQLite's online backup API to copy consistent pages even under concurrent readers/writers.

## 3. Restore & Rollback Procedure

SQLite does not support transactional multi-table `ALTER TABLE` rollbacks for all DDL changes, and ATLAS maintains a single clean SQLite migration history starting at `20261219000000_init_sqlite`. Treat pre-migration backups as the authoritative rollback mechanism:

1. **Stop all writers and readers** (`apps/api`, `apps/worker`, and any CLI tools).
2. **Remove stale WAL/SHM sidecars** belonging to the failed/corrupted database file (never leave an old `-wal` or `-shm` next to a restored `.db` file):
   ```bash
   rm -f data/atlas.db-wal data/atlas.db-shm
   ```
3. **Preserve the failed file for post-mortem inspection** (optional) and copy the verified backup into place:
   ```bash
   mv data/atlas.db data/atlas.db.broken.$(date +%Y%m%d-%H%M%S)
   cp backups/atlas-YYYYMMDD-HHMMSS.db data/atlas.db
   ```
4. **Verify integrity and migration state** before restarting services:
   ```bash
   sqlite3 data/atlas.db "PRAGMA integrity_check;"
   sqlite3 data/atlas.db "SELECT migration_name, finished_at FROM _prisma_migrations ORDER BY started_at;"
   ```
5. **Restart API and Worker** (`pnpm --filter @atlas/database exec prisma migrate deploy` is idempotent on a healthy database).

## 4. Schema & FTS5 Verification Queries

After restore or migration, verify the core SQLite objects:

```sql
PRAGMA journal_mode;
PRAGMA foreign_keys;
SELECT count(*) AS table_count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';
SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'code_chunks_fts';
SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'indexing_jobs_active_idempotency_key';
```
