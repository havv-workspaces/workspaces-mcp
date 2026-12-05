# workspaces-mcp

MCP server (stdio) cho workflow monorepo `workspaces`: liệt kê submodule, xem trạng thái đồng bộ, chạy test từng dự án, chuẩn bị bump con trỏ, đọc capacity máy. Không có tool nào chạy `git push`. Thiết kế chi tiết: [docs/design.md](docs/design.md).

## Trạng thái

- Đã có: 5 tool, server stdio, 86 test (offline, dùng repo git tạm, không chạm repo thật). Các test chứng minh: không đường nào chạy được `git push`, lệnh ngoài allowlist bị từ chối, đường dẫn thoát root và symlink bị từ chối, `bump_pointer` không `confirm` thì `git status` không đổi.
- **Chưa kiểm chứng**: chưa đăng ký và dùng thử trong Claude Code thật; `run_tests` mới được test bằng runner giả, chưa chạy `dotnet`/`go`/`pnpm`/`pytest` thật; đường `pnpm.cmd` qua `cmd.exe` trên Windows chưa thử thật.

## Tool (v0.1)

| Tool | Loại | Ghi chú |
|---|---|---|
| `list_submodules` | đọc | `.gitmodules` + `git submodule status` |
| `sync_status` | đọc | branch, dirty, ahead/behind upstream (không fetch), lệch con trỏ |
| `run_tests` | chạy | `project` (đường dẫn submodule) + `filter?` đơn giản; lệnh cố định theo runner |
| `bump_pointer` | ghi | mặc định chỉ trả diff dự kiến; `confirm=true` chỉ `git add -- <path>` (không commit/fetch/push) |
| `get_capacity` | đọc | đọc + validate `capacity.json` (schema v1, ajv) và trả `recommendations` |

## Cài đặt và build

```
corepack pnpm install
corepack pnpm build      # -> dist/
corepack pnpm test       # build + vitest
corepack pnpm typecheck
```

Yêu cầu Node >= 20. `corepack` đi kèm Node nên không cần cài `pnpm` riêng (hoặc `npm i -g pnpm`). Repo nằm trong workspace `node/` (`pnpm-workspace.yaml` khai `apps/*`): `pnpm install` chạy ở đây sẽ cài cho cả workspace và ghi lockfile ở `node/`. Muốn lockfile riêng trong repo như agentdeck và qa-skills thì thêm `--ignore-workspace`. Lệnh trên chạy được trên Windows, macOS và Linux (chỉ đường `pnpm.cmd` là riêng của Windows), nhưng mới thử trên Windows.

## Biến môi trường

- `WORKSPACES_ROOT`: root workspace. Nếu thiếu, dò ngược từ cwd tới thư mục có `.gitmodules`.
- `LLM_BENCH_CAPACITY`: đường dẫn `capacity.json` (mặc định `~/.llm-bench/capacity.json`).

## Đăng ký MCP (Claude Code)

Build trước (`corepack pnpm build` ra `dist/`), rồi:

```
# Windows (đường dẫn dùng dấu / cũng được)
claude mcp add workspaces -e WORKSPACES_ROOT=D:/Workspaces -- node D:/Workspaces/node/apps/workspaces-mcp/dist/index.js

# macOS / Linux
claude mcp add workspaces -e WORKSPACES_ROOT=$HOME/workspaces -- node $HOME/workspaces/node/apps/workspaces-mcp/dist/index.js
```

Kiểm tra: `claude mcp list`. Hoặc `.mcp.json`:

```json
{
  "mcpServers": {
    "workspaces": {
      "command": "node",
      "args": ["D:/Workspaces/node/apps/workspaces-mcp/dist/index.js"],
      "env": { "WORKSPACES_ROOT": "D:/Workspaces" }
    }
  }
}
```

## Bảo mật

- `shell:false`; allowlist theo lệnh + subcommand + cờ (chặn `git -c`, `--exec`, `pnpm exec/dlx`, `push`...).
- Đường dẫn phải nằm trong root (kể cả sau khi resolve symlink/junction).
- Trên Windows `pnpm` chạy qua `cmd.exe /d /c pnpm.cmd` với tham số đã kiểm charset chặt (filter không chứa khoảng trắng/ký tự đặc biệt).

## Phát triển

- Test tạo repo git tạm qua `tmpDir()` (`test/helpers.ts`); `test/setup.ts` tự xoá các thư mục `wsmcp-*` do chính lần chạy tạo và làm suite FAIL nếu còn sót. Không tạo thư mục tạm bằng `mkdtemp` trực tiếp trong test.

## Giấy phép

Chỉ dùng cá nhân, bảo lưu mọi quyền (xem LICENSE).
