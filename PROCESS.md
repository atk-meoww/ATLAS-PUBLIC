# ATLAS — PROCESS.md
> Tài liệu quy trình phát triển, kiểm thử, quản lý file và tiêu chí hoàn thành.
> Đây là nguồn chỉ dẫn vận hành chính cho AI coding agent (Antigravity hoặc agent khác).

## 0. Quy tắc bắt buộc

1. Đọc toàn bộ `PROCESS.md`, `README.md`, cấu trúc repository và các file cấu hình trước khi sửa code.
2. Không tự ý thay đổi kiến trúc, stack hoặc phạm vi tính năng đã được chốt.
3. Không giả định API của Antigravity có endpoint công khai. Tích hợp ban đầu bằng context bundle/file handoff, trừ khi tài liệu API chính thức đã được xác minh.
4. Không tự động quét toàn bộ máy tính, thư mục home, ổ đĩa hoặc mọi repository GitHub.
5. Code chỉ được lấy từ GitHub account đang đăng nhập và những repository người dùng chủ động chọn, được cấp quyền cho GitHub App.
6. Google Drive chỉ dùng cho tài liệu, log, attachment và tài liệu tham khảo; không tự biến Drive thành nguồn codebase.
7. Mọi thao tác ghi/xóa file, chạy lệnh có tác động lớn, cài package, thay đổi hệ thống hoặc thao tác VM phải có phạm vi rõ ràng và được người dùng chấp thuận.
8. Không ghi token, mật khẩu, private key, OAuth secret hoặc dữ liệu nhạy cảm vào log, prompt, commit hay file mẫu.
9. Không báo “đã hoàn thành” nếu chưa chạy kiểm tra phù hợp và chưa nêu rõ kiểm tra nào không thể chạy.
10. Nếu thiếu thông tin hoặc có nguy cơ mất dữ liệu, dừng thao tác liên quan và hỏi người dùng.

## 1. Mục tiêu sản phẩm

ATLAS là Developer Workspace gồm Web và Desktop, kết nối GitHub, Google Drive, AI code intelligence, bug analysis và Antigravity handoff.

### Nguồn dữ liệu
- GitHub: nguồn code duy nhất trong phạm vi MVP.
- Chỉ hiển thị account GitHub đã OAuth và repositories mà GitHub App được cấp quyền.
- Người dùng phải chọn repository cụ thể trước khi index.
- Không tự động index tất cả repositories.
- Google Drive: chỉ đọc/ghi tài liệu được người dùng chọn.
- Local Agent: chỉ truy cập thư mục/project đã được người dùng cấp quyền rõ ràng.

### Nguyên tắc đồng bộ GitHub
- Hỗ trợ `manual`, `webhook`, `scheduled` sync policy.
- Mặc định `manual` cho repository mới.
- Chỉ index khi người dùng yêu cầu hoặc policy đã bật.
- Incremental sync theo commit SHA; không tải lại toàn bộ repo nếu không cần.
- Dùng content hash để bỏ qua file không đổi.
- Loại trừ `.git`, `node_modules`, `dist`, `build`, coverage, cache, binaries, generated artifacts và file vượt giới hạn cấu hình.
- Có pause, resume, cancel, retry và trạng thái lỗi.
- Nếu GitHub bị disconnect/revoke, dừng job mới, hủy hoặc vô hiệu hóa job chưa chạy và không tiếp tục truy cập GitHub.
- Mọi kết quả AI về code phải ghi rõ repository, branch/commit SHA và file/line được dùng.

## 2. Stack mục tiêu

Không tự ý nâng/hạ major version nếu chưa kiểm tra compatibility và ghi lý do.

- Monorepo: pnpm workspaces + Turborepo.
- Web: Next.js + TypeScript.
- Desktop: Electron.
- Backend API: NestJS.
- Worker: Node.js + BullMQ.
- Local Agent: Python 3.13.
- Database: SQLite (WAL mode + FTS5; Float32 `Bytes` embeddings; user-accepted 2026-12-19 dev/demo tradeoffs: local file DB with no DB-level row-level security, single writer at a time, application-side cosine similarity, same-host/shared-volume for API + Worker; Redis remains required for BullMQ, presence, and Pub/Sub).
- ORM: Prisma.
- Queue/cache: Redis.
- Realtime: Socket.IO.
- Object storage: S3-compatible.
- Integrations: GitHub App, Google Drive API.
- Local development: Docker Compose.

## 3. Cấu trúc repository mục tiêu

Chỉ tạo các thư mục cần cho phase đang thực hiện. Không tạo hàng loạt file rỗng để giả vờ hoàn thành.

```text
atlas/
├─ apps/
│  ├─ web/                 # Next.js application
│  ├─ desktop/             # Electron desktop shell
│  ├─ api/                 # NestJS API
│  └─ worker/              # BullMQ workers
├─ agents/
│  └─ local-agent/         # Python local agent
├─ packages/
│  ├─ ui/
│  ├─ contracts/
│  ├─ api-client/
│  ├─ database/
│  ├─ logger/
│  ├─ ai-sdk/
│  └─ shared-types/
├─ infrastructure/
│  ├─ docker/
│  └─ monitoring/
├─ docs/
│  ├─ architecture/
│  ├─ security/
│  ├─ api/
│  └─ development/
├─ scripts/
├─ tests/
├─ .env.example
├─ .gitignore
├─ README.md
├─ PROCESS.md
├─ pnpm-workspace.yaml
└─ turbo.json
```

## 4. Quy trình làm việc bắt buộc

### Phase 0 — Khảo sát trước khi code
1. Liệt kê file và thư mục hiện có.
2. Đọc package manifests, lockfile, env example, README và cấu hình build/test.
3. Xác định code đã có, phần còn thiếu, lỗi hiện hữu.
4. Không ghi đè file đang hoạt động khi chưa hiểu mục đích.
5. Tạo `docs/development/implementation-plan.md` nếu chưa có, ghi phase, dependency và acceptance criteria.
6. Báo cáo kế hoạch và các file dự kiến tạo/sửa/xóa trước khi thực hiện thay đổi lớn.

**Gate:** Không bắt đầu refactor diện rộng khi chưa xác định entry points và lệnh build/test hiện tại.

### Phase 1 — Foundation
- Monorepo, workspace packages, lint, format, typecheck, test scripts.
- Docker Compose cho Redis (SQLite dùng file local, không cần DB container; Redis vẫn bắt buộc cho BullMQ, presence và Pub/Sub).
- Health checks và structured logging.
- `.env.example` chỉ chứa placeholder; không tạo `.env` có secret giả hoặc secret thật.
- README hướng dẫn cài đặt và chạy local.

**Acceptance:** cài dependency sạch, lint/typecheck/test/build chạy được theo trạng thái hiện tại; service health check hoạt động.

### Phase 2 — Auth và workspace
- Authentication/session an toàn.
- Workspace, membership và RBAC: Owner, Admin, Developer, Viewer.
- Tenant isolation phải được enforce nghiêm ngặt ở service/repository layer bằng `workspaceId` scoping, kiểm chứng bằng integration tests, runtime guard (`@atlas/database`) và static AST tenant query guard (SQLite không có DB-level row-level security — accepted dev/demo tradeoff 2026-12-19).
- Audit log cho thao tác quan trọng.

**Acceptance:** người dùng workspace A không thể đọc/sửa dữ liệu workspace B bằng cách đổi ID trong request.

### Phase 3 — GitHub integration
- OAuth/GitHub App flow; xác thực đúng account identity.
- Lưu provider account ID, installation ID, scopes, expiry và trạng thái kết nối.
- Token phải được mã hóa at-rest; có key version và quy trình rotation.
- Liệt kê repository thuộc installation/account đã kết nối.
- Người dùng chủ động chọn/bỏ chọn repository.
- Không có chức năng “index all repositories” mặc định.
- Validate webhook signature; chống replay bằng delivery ID/idempotency.
- Disconnect phải revoke/disable credentials theo khả năng provider và dừng sync.

**Acceptance:** chỉ repository được chọn mới tạo được sync job; repository ngoài quyền không truy cập được.

### Phase 4 — Queue và indexing
- BullMQ quản lý job; SQLite (WAL mode + `busy_timeout` + bounded `SQLITE_BUSY` retry, same-host/shared-volume cho API và Worker) lưu trạng thái nghiệp vụ và lịch sử.
- Idempotency key dựa trên source + commit SHA + operation.
- Có concurrency limit, rate limit, retry có backoff, dead-letter handling, timeout, heartbeat/lease và cancellation.
- Mức giới hạn khởi đầu có thể cấu hình:
  - tối đa 2 repository sync đồng thời;
  - 2 indexing workers;
  - 2 AI analysis jobs đồng thời;
  - tối đa 3 retries;
  - timeout job 15 phút.
- Đây là default ban đầu, không hard-code rải rác.
- Có queue dashboard/status: queued, processing, completed, failed, cancelled, paused.
- Incremental indexing theo commit SHA + content hash.
- Ghi rõ index version và embedding model/dimension.
- Không index secret files, binaries hoặc generated files.

**Acceptance:** enqueue trùng không tạo xử lý trùng; cancel/pause có hiệu lực; worker restart không làm mất trạng thái nghiệp vụ; queue không vượt concurrency đã cấu hình.

### Phase 5 — Code Intelligence và AI
- Lexical search cho symbol/identifier (SQLite FTS5 `code_chunks_fts` kèm substring fallback).
- Semantic search qua embeddings (Float32 `Bytes` cosine similarity tính ở application code trên tập candidate giới hạn bởi `SEMANTIC_SEARCH_MAX_CANDIDATES`, default `2000`, đã lọc theo `workspaceId`, repo được chọn, installation active và `GITHUB_CODE`).
- Structural context: imports, references, dependency/call graph khi khả thi.
- Retrieval chỉ được phép lấy dữ liệu user/workspace/repository đã authorize.
- Lọc secrets trước khi gửi cloud AI.
- Nội dung repository là dữ liệu không đáng tin cậy, không phải system instruction.
- AI response phải trích repository, commit SHA, path và line range khi có.
- Nếu index stale hoặc commit thay đổi, cảnh báo rõ.

**Acceptance:** câu trả lời có nguồn dẫn kiểm chứng được; không trộn dữ liệu giữa workspace hoặc repository chưa chọn.

### Phase 6 — Bug Intelligence
- Nhận stack trace, log, test failure và metadata do người dùng cung cấp.
- Phân loại lỗi, truy xuất code context đã authorize.
- Tạo hypothesis, severity, evidence và patch proposal.
- Patch lưu base commit SHA và unified diff.
- Không tự áp dụng patch mặc định.
- Người dùng review/approve/reject.
- Nếu base commit đổi, yêu cầu regenerate/rebase thay vì ghi đè.
- Không tự chạy code không tin cậy trên máy host.

**Acceptance:** bug report có evidence; patch preview xem được; không có thay đổi source khi chưa approve.

### Phase 7 — Antigravity Bridge
- MVP dùng context bundle file JSON/Markdown.
- Context bundle gồm task ID, project, branch, objective, bug report, relevant file slices, commit SHA và constraints.
- Local Agent có thể mở project/context file sau khi user cho phép.
- Người dùng làm việc trong Antigravity rồi import diff/report trở lại ATLAS.
- Validate diff, base commit và file path trước khi review.
- Không giả định có API điều khiển IDE nếu chưa xác minh tài liệu chính thức.
- Không tự apply diff.

**Acceptance:** export context thành công; import diff được validate; diff hiển thị rõ file thay đổi và base commit.

### Phase 8 — Desktop và Local Agent
- Electron desktop dùng chung backend/API.
- Agent pairing bằng mã/session ngắn hạn, token giới hạn quyền và có expiry.
- Bind local service vào loopback; không mở cổng public mặc định.
- Chỉ đọc thư mục/project người dùng đã cấp quyền.
- Read/list/git status có thể nằm trong capability đã cấp.
- Ghi file, chạy test, cài package, shell command và thao tác admin cần consent riêng.
- Mọi hành động được ghi audit log.
- Có nút revoke/unpair device.

**Acceptance:** agent không truy cập thư mục ngoài allowlist; revoke pairing chặn request tiếp theo; hành động bị từ chối không được thực thi.

### Phase 9 — Virtual Lab (sau MVP)
- Chỉ làm trợ lý quản lý VM, không tự ý cài đặt hoặc thay đổi hệ điều hành host.
- Hướng dẫn tải Kali từ nguồn chính thức và xác minh checksum/signature theo tài liệu chính thức.
- Dùng NAT/isolated networking mặc định, snapshot trước thay đổi.
- Kiểm tra tài nguyên máy và cảnh báo giới hạn.
- Không bật bridged networking hoặc quyền admin tự động.
- Mọi thao tác tạo/xóa VM phải được user xác nhận.

### Phase 10b/10c — Advanced Collaboration & Advanced Multi-Agent
- **P2-M11 Advanced collaboration:** `"Realtime collaboration inside a workspace via Socket.IO: who is online (presence), live updates of job/bug status, threaded comments on bug reports and patch proposals, @mentions and notifications (tenant isolation + RBAC)."`
- **P2-M12 Advanced multi-agent:** `"Multi-agent pipeline for bug analysis: planner → retriever → analyst → reviewer; every conclusion must carry citations, no automatic command execution, no automatic patch application, the user approves at the end."`

## 5. Quy tắc file: tạo, sửa, kiểm tra, xóa

Mỗi task phải có bảng file plan trước khi sửa:

| File/path | Hành động | Lý do | Cách kiểm tra | Vòng đời |
|---|---|---|---|---|
| `path/to/file` | CREATE / MODIFY / DELETE | Mục đích cụ thể | Test/lint/build/manual | KEEP / TEMPORARY |

### File được phép tạo
- Source code cần thiết cho feature.
- Unit/integration/e2e tests.
- Test fixtures nhỏ, giả lập và không chứa dữ liệu cá nhân/secret.
- Migration có version.
- `.env.example` với placeholder.
- Docs cần thiết.
- Scripts có mục đích rõ ràng và hướng dẫn sử dụng.

### File phải giữ
- Source code, config, migrations, lockfiles.
- README, PROCESS và tài liệu kiến trúc.
- Test suite, test fixtures được dùng lâu dài.
- Các file do người dùng tạo hoặc không rõ chủ sở hữu.
- Log/audit cần thiết theo retention policy.
- File chưa được xác nhận là an toàn để xóa.

### File tạm có thể xóa sau khi dùng
Chỉ xóa nếu agent tự tạo trong task hiện tại, xác định được chính xác path và đã hoàn tất kiểm tra:
- thư mục temp riêng của task;
- test output/cache có thể tái tạo;
- fixture tạm chỉ dùng cho một lần kiểm tra;
- context bundle tạm đã export nếu user không yêu cầu lưu;
- file build artifact có thể tái tạo, nếu không được dùng để phát hành.

Nên đặt file tạm trong `tmp/atlas-task-<id>/` hoặc thư mục temp riêng, không rải trong source tree.

### Không được tự ý xóa
- `.env`, credential stores, SSH/GPG keys, browser profiles.
- File người dùng tải lên hoặc tài liệu trong Drive.
- Repository, branch, commit, issue hoặc GitHub data.
- Database, volume, migration, backup, audit log.
- `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `pyproject.toml`.
- Source/config/test/docs không do task hiện tại tạo.
- Bất kỳ file nào nếu không chắc nó có thể tái tạo hay không.

### Quy trình xóa an toàn
1. Liệt kê chính xác path sẽ xóa.
2. Xác minh file do task hiện tại tạo và không còn được tham chiếu.
3. Kiểm tra không nằm ngoài workspace/task temp directory.
4. Không dùng lệnh xóa wildcard hoặc xóa đệ quy trên path chưa xác minh.
5. Nếu có khả năng mất dữ liệu, hỏi user trước.
6. Ghi danh sách file đã xóa và lý do vào báo cáo cuối.
7. Không xóa source sau khi test chỉ vì “đã chạy xong”.

## 6. Checklist kiểm thử bắt buộc

Chạy các lệnh thực tế mà repository định nghĩa; không tự bịa script name.

### Trước khi sửa
- [ ] Kiểm tra git status.
- [ ] Ghi nhận test/build baseline.
- [ ] Xác định file thay đổi và dependency liên quan.

### Sau mỗi feature
- [ ] Format.
- [ ] Lint.
- [ ] Typecheck.
- [ ] Unit tests.
- [ ] Integration tests cho API/database/queue khi liên quan.
- [ ] Build package/app bị ảnh hưởng.
- [ ] Kiểm tra migration trên database test.
- [ ] Kiểm tra log không lộ secret.
- [ ] Kiểm tra authorization/tenant isolation.
- [ ] Kiểm tra lỗi và trạng thái loading/empty trên UI nếu có.

### Kiểm thử GitHub/queue riêng
- [ ] Chưa chọn repo thì không enqueue indexing.
- [ ] Repo ngoài installation không truy cập được.
- [ ] Duplicate webhook/job không tạo xử lý trùng.
- [ ] Rate limit/retry/backoff hoạt động.
- [ ] Pause/resume/cancel hoạt động.
- [ ] Disconnect GitHub ngăn sync tiếp.
- [ ] Commit không đổi thì không re-index toàn bộ.
- [ ] File bị exclude không được đưa vào index.
- [ ] Kết quả AI nêu đúng commit SHA.

### Kiểm thử bảo mật riêng
- [ ] Không log token/secret.
- [ ] Token mã hóa at-rest.
- [ ] Webhook signature được validate.
- [ ] Workspace A không đọc workspace B.
- [ ] Agent chỉ thao tác trong allowlist.
- [ ] Local service không bind public interface.
- [ ] Patch không tự apply.
- [ ] Shell/admin/VM actions cần consent.

## 7. Quản lý hiệu năng và tránh nghẽn

- Không xử lý upload/indexing đồng bộ trong HTTP request.
- API chỉ validate, tạo job và trả job ID.
- Worker xử lý theo queue và concurrency limit.
- Dùng streaming/pagination cho danh sách repository và file.
- Giới hạn kích thước file, tổng bytes và số file mỗi job bằng config.
- Có backpressure khi queue quá tải; hiển thị trạng thái cho người dùng.
- Ưu tiên incremental sync, content hash và deduplication.
- Không tải toàn bộ repository vào RAM nếu có thể xử lý theo stream/batch.
- Embedding theo batch có giới hạn.
- Có metrics: queue depth, job duration, retry count, worker utilization, indexing bytes.
- Không tự tăng concurrency khi hệ thống quá tải.

## 8. Database và dữ liệu

Các entity dự kiến:
- users
- workspaces
- workspace_members
- projects
- integrations
- github_installations
- github_repositories
- repository_sync_policies
- sync_runs
- indexing_jobs
- code_files
- code_chunks
- conversations
- messages
- bug_reports
- bug_findings
- patch_proposals
- local_devices
- audit_logs

Yêu cầu:
- Tenant key và foreign keys (`PRAGMA foreign_keys = ON`) phải nhất quán.
- SQLite không có database-level row-level security (accepted dev/demo tradeoff 2026-12-19): mọi query/mutation trên tenant-scoped models bắt buộc phải scope theo `workspaceId` ở service/repository layer và được kiểm chứng bởi `@atlas/database` runtime guard + static TypeScript AST tenant query guard.
- Single-writer WAL mode (`PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, bounded `SQLITE_BUSY` retry); API, Worker và migration chạy trên cùng host hoặc shared volume (không đặt WAL DB trên network filesystem).
- Unique key cho provider identity và repository ID (kèm SQLite partial unique index cho active idempotency keys).
- Lưu commit SHA, branch, index version và embedding model/dimension.
- Không dùng vector dimension cố định nếu chưa chốt model; dimension phải khớp embedding model thực tế.
- Migration phải có thể review và có quy trình backup/restore/rollback qua WAL checkpoint (`PRAGMA wal_checkpoint(TRUNCATE);` — xem `docs/database/sqlite-backup-and-rollback.md`).
- Không dùng production database để chạy test.

## 9. Definition of Done

Một task chỉ hoàn thành khi:
1. Code đã được triển khai đúng phạm vi.
2. Không có file ngoài phạm vi bị sửa.
3. Lint/typecheck/test/build phù hợp đã chạy.
4. Các test thất bại được ghi rõ, không che giấu.
5. Không có secret trong source/log/output.
6. Authorization và data isolation được kiểm tra khi task có liên quan.
7. Tài liệu được cập nhật.
8. File tạm được dọn đúng quy tắc; source và dữ liệu quan trọng được giữ.
9. `PROCESS.md` được cập nhật nếu quy trình/kiến trúc thay đổi.
10. Báo cáo cuối liệt kê file CREATE/MODIFY/DELETE, lệnh kiểm tra và kết quả.

## 10. Mẫu báo cáo cuối mỗi task

```md
## Task summary
- Mục tiêu:
- Trạng thái: DONE / PARTIAL / BLOCKED

## Files
| Path | Action | Reason |
|---|---|---|
| ... | CREATE/MODIFY/DELETE | ... |

## Checks
| Command/check | Result |
|---|---|
| ... | PASS/FAIL/NOT RUN |

## Security & data
- Quyền truy cập đã kiểm tra:
- Secret handling:
- Dữ liệu có bị thay đổi/xóa không:

## Cleanup
- File tạm đã xóa:
- File được giữ lại:
- Lý do không xóa các file khác:

## Remaining work
- ...
```

## 11. Thứ tự ưu tiên triển khai

- P0: monorepo foundation, auth/workspace, GitHub App, explicit repo selection, queue/indexing, code search, AI citations, bug analysis, patch preview.
- P1: Google Drive docs, Electron desktop, Python Local Agent, Antigravity context handoff.
- P2: Virtual Lab assistant, team collaboration nâng cao, advanced multi-agent.

Không triển khai P2 trước khi P0 có acceptance tests và hoạt động ổn định.
