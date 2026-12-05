# workspaces-mcp

[English](README.md) · Giấy phép MIT · bản 0.1.x (giai đoạn đầu)

[MCP](https://modelcontextprotocol.io) server (stdio) cho workflow nhiều repo ("monorepo gồm các submodule"): liệt kê submodule, xem trạng thái đồng bộ, chạy test từng dự án, chuẩn bị bump con trỏ submodule, đọc capacity máy. **Không có tool nào chạy được `git push`.** Thiết kế chi tiết: [docs/design.md](docs/design.md).

> Không liên kết với và không được Anthropic bảo trợ. Trạng thái: giai đoạn đầu (0.1.x), mới thử trên Windows. Xem [Chưa kiểm chứng](#chưa-kiểm-chứng).

## Tool

| Tool | Loại | Ghi chú |
|---|---|---|
| `list_submodules` | đọc | `.gitmodules` + `git submodule status` |
| `sync_status` | đọc | branch, dirty, ahead/behind upstream (không fetch), lệch con trỏ |
| `run_tests` | chạy | `project` (đường dẫn submodule) + `filter` đơn giản tùy chọn; lệnh cố định theo runner |
| `bump_pointer` | ghi | mặc định chỉ trả diff dự kiến; `confirm=true` chỉ chạy `git add -- <path>` (không commit, fetch hay push) |
| `get_capacity` | đọc | đọc và validate `capacity.json` (schema v1, ajv) do [llm-bench](https://github.com/havv-workspaces/llm-bench) ghi, trả `recommendations` |

## Bảo mật

- Không tool nào chạy `git push`, `git commit` hay `git fetch`; allowlist từ chối các lệnh này.
- `bump_pointer` chỉ stage: không có `confirm=true` thì chỉ trả diff dự kiến và không đổi gì; có `confirm=true` thì chạy `git add -- <path>` và không gì khác.
- `shell:false`; lệnh ngoài đi qua allowlist theo lệnh + subcommand + cờ (chặn `git -c`, `--exec`, `pnpm exec/dlx`, `push`...).
- Mọi đường dẫn dự án phải nằm trong root workspace, kể cả sau khi resolve symlink/junction.
- Lượt chạy test có timeout và giới hạn dung lượng output.
- Trên Windows `pnpm` chạy qua `cmd.exe /d /c pnpm.cmd` với tham số đã kiểm charset chặt (filter không chứa khoảng trắng hay ký tự đặc biệt).
- Bộ test offline dùng repo git tạm, không chạm repo thật. Test kiểm tra: không đường nào chạy được `git push`, lệnh ngoài allowlist bị từ chối, đường dẫn thoát root và symlink bị từ chối, `bump_pointer` không `confirm` thì `git status` không đổi.

## Cài đặt và build

Yêu cầu Node >= 20 (`corepack` đi kèm Node nên không cần cài `pnpm` riêng). Server nói chuyện MCP qua stdio (`node dist/index.js`); chỉ ghi log ra stderr.

```
corepack pnpm install --ignore-workspace
corepack pnpm build      # -> dist/
corepack pnpm test       # build + vitest
corepack pnpm typecheck
```

Các lệnh chạy được trên Windows, macOS và Linux (chỉ đường `pnpm.cmd` là riêng của Windows) nhưng mới chạy thật trên Windows.

## Biến môi trường

- `WORKSPACES_ROOT`: root workspace. Nếu thiếu, server dò ngược từ thư mục hiện tại tới thư mục có `.gitmodules`.
- `LLM_BENCH_CAPACITY`: đường dẫn `capacity.json` (mặc định `~/.llm-bench/capacity.json`).

## Đăng ký với Claude Code

Build trước (`corepack pnpm build` ra `dist/`), rồi:

```
claude mcp add workspaces -e WORKSPACES_ROOT=<đường-dẫn-workspace> -- node <đường-dẫn>/workspaces-mcp/dist/index.js
```

Kiểm tra bằng `claude mcp list`. Hoặc dùng `.mcp.json`:

```json
{
  "mcpServers": {
    "workspaces": {
      "command": "node",
      "args": ["<đường-dẫn>/workspaces-mcp/dist/index.js"],
      "env": { "WORKSPACES_ROOT": "<đường-dẫn-workspace>" }
    }
  }
}
```

## Chưa kiểm chứng

Bề mặt tool được phủ bằng bộ test offline, không phải bằng một MCP client thật.

- Chưa đăng ký và dùng thử trong phiên Claude Code thật.
- `run_tests` mới được thử với runner giả; chưa chạy `dotnet`, `go`, `pnpm` hay `pytest` thật.
- Đường `pnpm.cmd` qua `cmd.exe` trên Windows chưa thử thật.
- Mới dùng trên Windows; macOS và Linux chưa thử.
- Các workflow phát hành chưa chạy lần nào.

## Phát triển

Test tạo repo git tạm qua `tmpDir()` (`test/helpers.ts`); `test/setup.ts` xoá các thư mục `wsmcp-*` do chính lần chạy tạo và làm suite FAIL nếu còn sót. Không tạo thư mục tạm bằng `mkdtemp` trực tiếp trong test.

## Phát hành

`.github/workflows/version-bump.yml` nâng patch trên `dev` một lần cho mỗi chu kỳ phát hành; `.github/workflows/release.yml` mỗi ngày tạo GitHub Release nếu version trên `main` chưa có tag.

## Giấy phép

[MIT](LICENSE) © 2026 Vu Van Ha
