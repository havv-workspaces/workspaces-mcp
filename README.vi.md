# workspaces-mcp

[English](README.md) · Giấy phép MIT · bản 0.1.x (giai đoạn đầu)

[MCP](https://modelcontextprotocol.io) server (stdio) cho workflow nhiều repo ("monorepo gồm các submodule"): liệt kê submodule, xem trạng thái đồng bộ, chạy test từng dự án, chuẩn bị bump con trỏ submodule, đọc capacity máy. **Không có tool nào chạy được `git push`.** Thiết kế chi tiết: [docs/design.md](docs/design.md).

> Không liên kết với và không được Anthropic bảo trợ. Trạng thái: giai đoạn đầu (0.1.x), mới thử trên Windows. Xem [Chưa kiểm chứng](#chưa-kiểm-chứng).

## Tool

| Tool | Loại | Ghi chú |
|---|---|---|
| `list_submodules` | đọc | `.gitmodules` + `git submodule status` |
| `sync_status` | đọc | branch, dirty (nội dung khác; chỉ khác ký tự xuống dòng thì vẫn sạch), số file đổi, cờ file chưa theo dõi, ahead/behind upstream (không fetch), lệch con trỏ |
| `run_tests` | chạy | `project` (đường dẫn submodule) + `filter` đơn giản tùy chọn; lệnh cố định theo runner |
| `bump_pointer` | ghi | mặc định chỉ trả diff một dòng, số commit con trỏ dịch chuyển, con trỏ có lùi hay không và 50 commit mới nhất; `confirm=true` chỉ chạy `git add -- <path>` (không commit, fetch hay push) |
| `get_capacity` | đọc | đọc và validate `capacity.json` (schema v1, ajv) do [llm-bench](https://github.com/havv-workspaces/llm-bench) ghi, trả `recommendations` |

## Bảo mật

- Không tool nào chạy `git push`, `git commit` hay `git fetch`; allowlist từ chối các lệnh này.
- `bump_pointer` chỉ stage: không có `confirm=true` thì chỉ trả diff dự kiến và không đổi gì; có `confirm=true` thì chạy `git add -- <path>` và không gì khác.
- `shell:false`; lệnh ngoài đi qua allowlist theo lệnh + subcommand + cờ (chặn `git -c`, `--exec`, `pnpm exec/dlx`, `push`...).
- Mọi đường dẫn dự án phải nằm trong root workspace, kể cả sau khi resolve symlink/junction.
- Lượt chạy test có timeout (cả cây tiến trình bị dừng) và giới hạn dung lượng output.
- Trên Windows `pnpm` chạy qua `cmd.exe /d /c pnpm.cmd` với tham số đã kiểm charset chặt (filter không chứa khoảng trắng hay ký tự đặc biệt).
- Bộ test offline dùng repo git tạm, không chạm repo thật. Test kiểm tra: không đường nào chạy được `git push`, lệnh ngoài allowlist bị từ chối, đường dẫn thoát root và symlink bị từ chối, `bump_pointer` không `confirm` thì `git status` không đổi.

## Giới hạn

Phản hồi luôn nhỏ dù repo lớn đến đâu. Nếu có phần bị cắt hoặc quá giờ, phản hồi báo trong trường `limits` (phản hồi bình thường không có trường thêm).

| Giới hạn | Giá trị |
|---|---|
| Một phản hồi | 64 KiB; dài hơn thì bị rút ngắn và `limits.truncated` là true. Danh sách thành `{ "items": [...], "limits": {...} }` |
| Danh sách | tối đa 50 mục, `limits.omitted` đếm phần còn lại |
| Một lệnh git | 30 giây, rút ngắn theo thời gian còn lại của lần gọi tool |
| `sync_status` cả lần | 45 giây; mục chưa kịp chạy có `skipped: "deadline"`, repo bị kẹt có `timedOut: true` và nằm trong `limits.timedOut` |
| Đếm thay đổi của `sync_status` | `trackedChanges` chính xác tới 256 KiB danh sách, quá đó là `-1` ("nhiều hơn đã đếm") |
| `bump_pointer` | `commits` đếm `from..to`, `sample` giữ 50 commit mới nhất |
| `run_tests` | 10 phút; trả 20.000 ký tự cuối của đầu ra (kết quả nằm ở cuối) |

`dirty` nghĩa là "nội dung khác, hoặc có file chưa theo dõi", cùng quy tắc với `scripts/devctl.ps1`. Riêng `git status` còn liệt kê cả file chỉ khác ký tự xuống dòng (`core.autocrlf`) khi nó không làm mới được index, mà server không bao giờ để nó làm vậy. Tuỳ chọn: `git config core.untrackedCache true` và `core.fsmonitor true` giúp thư mục làm việc rất lớn nhanh hơn; server không bao giờ đổi cấu hình git.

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

## Server Rust (tuỳ chọn)

Thư mục `rust/` chứa bản port sang Rust với đúng 5 tool, cùng tên, schema đầu vào và trường đầu ra. Không cần Node và dùng ít bộ nhớ hơn nhiều: đo trên workspace 14 submodule (1000 lần gọi `sync_status`) khoảng 5 MB lúc đầu và 9,5 MB lúc cuối, so với 72 MB và 183 MB của server Node. Tốc độ gần như như nhau vì thời gian nằm ở việc chạy `git`.

Cách dùng Rust ở đây: bản port là cách triển khai thứ hai của cùng một server, không thay thế bản TypeScript. Nó dùng SDK `rmcp` chính thức qua stdio và được giữ khớp với server TypeScript bằng test, không bằng tay:

- `test/fixtures/allowlist.json` là danh sách duy nhất các lệnh được phép và bị từ chối; test TypeScript và test Rust cùng đọc file này. Mẫu regex của Rust dùng lớp ký tự ASCII vì `\w` của Rust khớp cả Unicode còn của JavaScript thì không.
- `test/parity.test.ts` khởi động cả hai server trên cùng một workspace tạm và đòi danh sách tool giống nhau, câu trả lời giống nhau, cùng tên và phiên bản server.
- CI chạy test Rust và TypeScript trên Linux và Windows ở mọi lần push lên `dev`.

Mỗi bản phát hành có các file sau (trang Releases):

| File | Nền tảng |
|---|---|
| `workspaces-mcp-x86_64-pc-windows-msvc.exe` | Windows x64 |
| `workspaces-mcp-x86_64-unknown-linux-musl` | Linux x64 (liên kết tĩnh, mọi bản phân phối, gồm Ubuntu) |
| `workspaces-mcp-aarch64-apple-darwin` | macOS Apple silicon |
| `workspaces-mcp-x86_64-apple-darwin` | macOS Intel |
| `SHA256SUMS` | checksum của các file trên |

Tải file đúng với máy bạn và đối chiếu với `SHA256SUMS` (`sha256sum -c --ignore-missing SHA256SUMS` trên Linux và macOS, `Get-FileHash <file>` trên Windows). File chưa được ký: Windows SmartScreen hoặc macOS Gatekeeper có thể cảnh báo ở lần chạy đầu. Trên Linux và macOS chạy `chmod +x` trước. Sau đó đăng ký như server Node:

```
claude mcp add workspaces -e WORKSPACES_ROOT=<đường-dẫn-workspace> -- <đường-dẫn>/workspaces-mcp-x86_64-unknown-linux-musl
```

Không có gì tự tải về lúc chạy. Muốn tự build: `cd rust && cargo build --release` (Rust stable). `pnpm test` còn chạy một test đối chiếu: khởi động cả hai server trên cùng một workspace tạm và yêu cầu trả lời giống nhau; test bị bỏ qua nếu chưa có `rust/target/release/workspaces-mcp`, và thất bại khi `CI=true`.

## Chưa kiểm chứng

Bề mặt tool được phủ bằng bộ test offline, không phải bằng một MCP client thật.

- Server Node chưa được đăng ký và dùng thử trong phiên Claude Code thật. Server Rust (bản release trên Windows) thì đã: qua `claude -p` với cấu hình MCP tạm, Claude gọi `list_submodules`, `bump_pointer` (chạy thử) và `get_capacity` và nhận câu trả lời đúng (`get_capacity` trả `NOT_FOUND` vì chưa có `capacity.json`, giống server Node). `sync_status` và `run_tests` chưa thử qua Claude.
- `run_tests` mới được thử với runner giả; chưa chạy `dotnet`, `go`, `pnpm` hay `pytest` thật.
- Đường `pnpm.cmd` qua `cmd.exe` trên Windows chưa thử thật.
- Mới dùng thật trên Windows. Bản Linux và macOS do CI build; test trên Linux lần đầu chạy ở lần push đầu tiên của `.github/workflows/ci.yml`, còn binary macOS chỉ được build chứ CI không chạy.
- Workflow phát hành chưa chạy lần nào; ma trận build Rust và bước checksum chưa được kiểm chứng cho tới lần phát hành đầu tiên.

## Phát triển

Test tạo repo git tạm qua `tmpDir()` (`test/helpers.ts`); `test/setup.ts` xoá các thư mục `wsmcp-*` do chính lần chạy tạo và làm suite FAIL nếu còn sót. Không tạo thư mục tạm bằng `mkdtemp` trực tiếp trong test.

## Phát hành

`.github/workflows/version-bump.yml` nâng patch trên `dev` một lần cho mỗi chu kỳ phát hành; `.github/workflows/ci.yml` chạy test TypeScript và Rust trên Linux và Windows cho mỗi lần push vào `dev`; `.github/workflows/release.yml` chạy lại CI đó, build server Rust cho bốn nền tảng rồi mỗi ngày tạo GitHub Release (binary và `SHA256SUMS`) nếu version trên `main` chưa có tag. Trên repo private, các job macOS tính gấp mười lần vào số phút miễn phí và chỉ chạy khi có version mới.

## Giấy phép

[MIT](LICENSE) © 2026 Vu Van Ha
