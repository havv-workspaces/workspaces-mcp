# workspaces-mcp

MCP server (stdio) cho workflow monorepo `workspaces`: liệt kê submodule, xem trạng thái đồng bộ, chạy test từng dự án, chuẩn bị bump con trỏ, đọc capacity máy. Không có tool nào chạy `git push`. Thiết kế chi tiết: [docs/design.md](docs/design.md).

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

## Biến môi trường

- `WORKSPACES_ROOT`: root workspace. Nếu thiếu, dò ngược từ cwd tới thư mục có `.gitmodules`.
- `LLM_BENCH_CAPACITY`: đường dẫn `capacity.json` (mặc định `~/.llm-bench/capacity.json`).

## Đăng ký MCP (Claude Code)

```
claude mcp add workspaces -e WORKSPACES_ROOT=D:/Workspaces -- node D:/Workspaces/node/apps/workspaces-mcp/dist/index.js
```

Hoặc `.mcp.json`:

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

## Giấy phép

Chỉ dùng cá nhân, bảo lưu mọi quyền (xem LICENSE).
