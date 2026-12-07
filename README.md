# workspaces-mcp

[Tiếng Việt](README.vi.md) · MIT licensed · version 0.1.x (early)

An [MCP](https://modelcontextprotocol.io) server (stdio) for a multi-repo ("monorepo of submodules") workflow: list submodules, check sync status, run a project's tests, prepare a submodule pointer bump, and read machine capacity. **No tool can run `git push`.** Design notes: [docs/design.md](docs/design.md).

> Not affiliated with or endorsed by Anthropic. Status: early (0.1.x), tested on Windows only. See [Not yet verified](#not-yet-verified).

## Tools

| Tool | Kind | Notes |
|---|---|---|
| `list_submodules` | read | `.gitmodules` + `git submodule status` |
| `sync_status` | read | branch, dirty (content differs; a line-ending-only change is clean), changed-file count, untracked flag, ahead/behind upstream (no fetch), pointer drift |
| `run_tests` | run | `project` (submodule path) + an optional simple `filter`; the command is fixed per runner |
| `bump_pointer` | write | dry-run by default (returns a one-line diff, the number of commits moved, whether the pointer moves backwards and the newest 50 commits); `confirm=true` only runs `git add -- <path>` (never commit, fetch or push) |
| `get_capacity` | read | reads and validates a `capacity.json` (schema v1, ajv) written by [llm-bench](https://github.com/havv-workspaces/llm-bench) and returns its `recommendations` |

## Security

- No tool runs `git push`, `git commit` or `git fetch`; the allowlist rejects them.
- `bump_pointer` only stages: without `confirm=true` it returns the planned diff and changes nothing; with `confirm=true` it runs `git add -- <path>` and nothing else.
- `shell:false`; external commands go through an allowlist of command + subcommand + flags (it blocks `git -c`, `--exec`, `pnpm exec/dlx`, `push`, ...).
- Every project path must stay inside the workspace root, also after resolving symlinks/junctions.
- Test runs have a timeout (the whole process tree is killed) and an output size cap.
- On Windows `pnpm` runs through `cmd.exe /d /c pnpm.cmd` with strictly charset-checked arguments (a filter has no spaces or special characters).
- The offline test suite uses temporary git repos and never touches a real repo. It checks that no code path can run `git push`, that commands outside the allowlist are rejected, that paths escaping the root and symlinks are refused, and that `bump_pointer` without `confirm` leaves `git status` unchanged.

## Limits

Responses stay small however large the repository is. If something was cut or timed out, the response says so in a `limits` field (clean responses carry no extra field).

| Limit | Value |
|---|---|
| One response | 64 KiB; a longer one is shortened and `limits.truncated` is true. A list becomes `{ "items": [...], "limits": {...} }` |
| Lists | at most 50 items, `limits.omitted` counts the rest |
| One git call | 30 s, shortened to the time left in the tool call |
| `sync_status` as a whole | 45 s; entries not started in time have `skipped: "deadline"`, a stuck repository has `timedOut: true` and is listed in `limits.timedOut` |
| `sync_status` change count | `trackedChanges` is exact up to 256 KiB of listing, then `-1` ("more than counted") |
| `bump_pointer` | `commits` counts `from..to`, `sample` holds the newest 50 |
| `run_tests` | 10 minutes; the last 20,000 characters of output are returned (the verdict is at the end) |

`dirty` means "content differs, or there are untracked files", the same rule `scripts/devctl.ps1` uses. `git status` alone also lists files that differ only by line endings (`core.autocrlf`) when it cannot refresh the index, which the server never lets it do. Optionally, `git config core.untrackedCache true` and `core.fsmonitor true` speed up very large working trees; the server never changes git configuration.

## Install and build

Requires Node >= 20 (`corepack` ships with Node, so no separate `pnpm` is needed). The server speaks MCP over stdio (`node dist/index.js`); it logs only to stderr.

```
corepack pnpm install --ignore-workspace
corepack pnpm build      # -> dist/
corepack pnpm test       # build + vitest
corepack pnpm typecheck
```

The commands work on Windows, macOS and Linux (only the `pnpm.cmd` path is Windows-specific) but have only been run on Windows.

## Environment variables

- `WORKSPACES_ROOT`: the workspace root. If unset, the server walks up from the current directory to a folder that has `.gitmodules`.
- `LLM_BENCH_CAPACITY`: path of `capacity.json` (default `~/.llm-bench/capacity.json`).

## Register with Claude Code

Build first (`corepack pnpm build` writes `dist/`), then:

```
claude mcp add workspaces -e WORKSPACES_ROOT=<path-to-your-workspace> -- node <path-to>/workspaces-mcp/dist/index.js
```

Check with `claude mcp list`. Or in `.mcp.json`:

```json
{
  "mcpServers": {
    "workspaces": {
      "command": "node",
      "args": ["<path-to>/workspaces-mcp/dist/index.js"],
      "env": { "WORKSPACES_ROOT": "<path-to-your-workspace>" }
    }
  }
}
```

## Rust server (optional)

`rust/` holds a Rust port with the same five tools, names, input schemas and output fields. It needs no Node and uses far less memory: measured on a 14-submodule workspace (1000 `sync_status` calls) about 5 MB at start and 9.5 MB at the end, against 72 MB and 183 MB for the Node server. Speed is about the same, because the time goes to running `git`.

How Rust is used here: the port is a second implementation of the same server, not a replacement. It uses the official `rmcp` SDK over stdio and is kept in step with the TypeScript server by tests, not by hand:

- `test/fixtures/allowlist.json` is the single list of allowed and refused commands; both the TypeScript and the Rust tests read it. The Rust patterns use ASCII character classes because `\w` in Rust matches Unicode and in JavaScript it does not.
- `test/parity.test.ts` starts both servers on the same temporary workspace and requires equal tool lists, equal answers and the same server name and version.
- CI runs the Rust and TypeScript tests on Linux and Windows for every push to `dev`.

Each release has these files (Releases page):

| File | Platform |
|---|---|
| `workspaces-mcp-x86_64-pc-windows-msvc.exe` | Windows x64 |
| `workspaces-mcp-x86_64-unknown-linux-musl` | Linux x64 (static, any distribution, Ubuntu included) |
| `workspaces-mcp-aarch64-apple-darwin` | macOS Apple silicon |
| `workspaces-mcp-x86_64-apple-darwin` | macOS Intel |
| `SHA256SUMS` | checksums of the files above |

Download the one for your machine and check it against `SHA256SUMS` (`sha256sum -c --ignore-missing SHA256SUMS` on Linux and macOS, `Get-FileHash <file>` on Windows). The binaries are not signed: Windows SmartScreen or macOS Gatekeeper may warn on first run. On Linux and macOS run `chmod +x` first. Then register it like the Node server:

```
claude mcp add workspaces -e WORKSPACES_ROOT=<path-to-your-workspace> -- <path-to>/workspaces-mcp-x86_64-unknown-linux-musl
```

Nothing downloads anything for you at run time. To build it yourself: `cd rust && cargo build --release` (Rust stable). `pnpm test` also runs a parity test that starts both servers on the same temporary workspace and requires equal answers; it is skipped when `rust/target/release/workspaces-mcp` does not exist, and fails when `CI=true`.

## Not yet verified

The tool surface is covered by an offline test suite, not by a real MCP client.

- The Node server has not been registered and used in a real Claude Code session yet. The Rust server (Windows release build) has: through `claude -p` with a temporary MCP config, Claude called `list_submodules`, `bump_pointer` (dry run) and `get_capacity` and got correct answers (`get_capacity` returned `NOT_FOUND` because no `capacity.json` existed, the same as the Node server). `sync_status` and `run_tests` were not tried through Claude.
- `run_tests` is only exercised with a stub runner; it has not run real `dotnet`, `go`, `pnpm` or `pytest` runs.
- The `pnpm.cmd` path through `cmd.exe` on Windows has not been tried for real.
- Only Windows has been used for real. Linux and macOS builds are produced by CI; the Linux tests run there for the first time on the first push of `.github/workflows/ci.yml`, and the macOS binaries are built but never run by CI.
- The release workflow has not run yet; its Rust build matrix and checksum step are untested until the first release.

## Development

Tests create temporary git repos through `tmpDir()` (`test/helpers.ts`); `test/setup.ts` removes the `wsmcp-*` directories a run created and fails the suite if any is left. Do not create temp directories with `mkdtemp` directly in tests.

## Releases

`.github/workflows/version-bump.yml` bumps the patch version on `dev` once per release cycle; `.github/workflows/ci.yml` runs the TypeScript and Rust tests on Linux and Windows for every push to `dev`; `.github/workflows/release.yml` runs it again, builds the Rust server for four platforms and publishes a GitHub Release (binaries and `SHA256SUMS`) once a day when the version on `main` has no tag yet. On a private repository the macOS jobs count ten times against the free minutes, and they only run when a new version is released.

## License

[MIT](LICENSE) © 2026 Vu Van Ha
