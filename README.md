# workspaces-mcp

MCP server cho workflow monorepo `workspaces`: cho AI agent liệt kê submodule, xem trạng thái đồng bộ, chạy test từng dự án, và bump con trỏ ở chế độ dry-run.

> Trạng thái: khung dự án, chưa có mã. Kiến trúc tổng thể nằm ở README của repo `workspaces`.

## Tool dự kiến (v0.1)

| Tool | Loại | Ghi chú |
|---|---|---|
| `list_submodules` | đọc | từ `git submodule status` |
| `sync_status` | đọc | bọc `devctl status` |
| `run_tests` | chạy | theo từng dự án (dotnet/go/pytest/pnpm) |
| `bump_pointer` | ghi | mặc định dry-run; cần cờ xác nhận mới thực thi |
| `get_capacity` | đọc | đọc `capacity.json` do `llm-bench` ghi |

Không có tool nào chạy `git push`.

## Cấu trúc

```
src/tools/   mỗi tool một file
test/
```

## Giấy phép

Chỉ dùng cá nhân, bảo lưu mọi quyền (xem LICENSE).
