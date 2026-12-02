# workspaces-mcp — thiết kế

## Mục tiêu
MCP server (stdio) cho AI agent làm việc với monorepo `workspaces`: liệt kê submodule, xem trạng thái đồng bộ, chạy test từng dự án, chuẩn bị bump con trỏ, đọc capacity. Không có tool nào push.

## 5 tool
| Tool | Ghi? | Tham số | Ghi chú |
|---|---|---|---|
| `list_submodules` | không | - | Parse `git submodule status` + `.gitmodules` |
| `sync_status` | không | - | Git trực tiếp (branch, ahead/behind, dirty, pointer lệch). `devctl.ps1` chỉ phụ |
| `run_tests` | chạy | `project`, `filter?` | Không nhận args tự do |
| `bump_pointer` | ghi | `path`, `confirm=false` | false: chỉ trả diff dự kiến; true: chỉ `git add <path>`; không commit/fetch/push |
| `get_capacity` | không | - | Đọc `capacity.json`, validate ajv theo schema v1 (llm-bench 307dccb), trả `recommendations`; lỗi có cấu trúc `{ok:false,error:{code,message,details?}}` |

Không có tool sync ghi.

## Root
`WORKSPACES_ROOT` (env), fallback dò lên từ cwd tới thư mục có `.gitmodules`.

## Bảo mật
- `shell:false`, args dạng mảng.
- Allowlist theo cặp lệnh + subcommand + cờ:
  - `git`: `status`, `submodule status`, `rev-parse`, `diff`, `log`, `rev-list`, `ls-files`, `config --file .gitmodules --get-regexp`, `add -- <path>`. Chặn `-c`, `--exec`, `push`, `--upload-pack`...
  - `pnpm`: `test`, `run test`; chặn `exec`, `dlx`, `-C`/`--dir` tự do.
  - `dotnet test`, `go test ./...`, `pytest` kèm filter đã kiểm tra.
- Đường dẫn: resolve + realpath, phải nằm trong root; từ chối `..`, tuyệt đối ngoài root, symlink thoát ra ngoài.
- Project của `run_tests` phải là submodule có thật; filter chỉ cho ký tự an toàn.

## Kiểm thử
vitest; repo git tạm, không chạm repo thật. Tiêu chí: không chạy được `git push`; ngoài allowlist bị từ chối; path escape bị từ chối; `bump_pointer` không confirm => `git status` không đổi; server stdio liệt kê đúng 5 tool.

## get_capacity
File: `LLM_BENCH_CAPACITY` hoặc `~/.llm-bench/capacity.json` (agent không truyền đường dẫn). Chấp nhận mọi `1.x.y`, từ chối major khác (`UNSUPPORTED_VERSION`), bỏ qua trường lạ. Mã lỗi: `NOT_FOUND`, `UNREADABLE`, `INVALID_JSON`, `UNSUPPORTED_VERSION`, `SCHEMA_INVALID`. Schema ở `schema/capacity.schema.json` (bản sao nguyên văn từ llm-bench 307dccb; fixture test ở `test/fixtures/capacity`).

## Windows
`pnpm` là shim `.cmd` nên chạy qua `cmd.exe /d /c pnpm.cmd`; filter pnpm giới hạn `[w.:/\-]`.
