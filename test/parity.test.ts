// Differential test: the TypeScript server (dist/index.js) and the Rust server answer the same requests over stdio
// against the SAME temporary workspace; results must be equal. Skipped when the Rust binary is missing, unless CI=true.
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, describe, expect, it } from "vitest";
import { addEmptyCommits, cleanupTmpDirs, git, makeWorkspaceN, tmpDir } from "./helpers.js";

afterAll(cleanupTmpDirs);

const exe = process.platform === "win32" ? "workspaces-mcp.exe" : "workspaces-mcp";
const rustBin = process.env.WSMCP_RUST_BIN ?? path.join(import.meta.dirname, "..", "rust", "target", "release", exe);
const tsEntry = path.join(import.meta.dirname, "..", "dist", "index.js");
const haveRust = existsSync(rustBin);
if (!haveRust && process.env.CI === "true") throw new Error(`CI requires the Rust binary: ${rustBin}`);
const suite = haveRust ? describe : describe.skip;

type Reply = { isError?: boolean; content: { type: string; text: string }[] };
interface Server {
  call(name: string, args?: Record<string, unknown>): Promise<{ isError: boolean; json: any }>;
  tools(): Promise<any[]>;
  info(): { name: string; version: string } | undefined;
  close(): Promise<void>;
}

async function start(command: string, args: string[], env: Record<string, string>): Promise<Server> {
  const transport = new StdioClientTransport({ command, args, env: { ...(process.env as Record<string, string>), ...env }, stderr: "pipe" });
  const client = new Client({ name: "parity", version: "0" });
  await client.connect(transport);
  return {
    async call(name, a = {}) {
      const r = (await client.callTool({ name, arguments: a })) as Reply;
      return { isError: r.isError === true, json: JSON.parse(r.content[0]!.text) };
    },
    async tools() {
      return (await client.listTools()).tools;
    },
    info: () => client.getServerVersion(),
    close: () => client.close(),
  };
}

async function both(root: string, env: Record<string, string> = {}): Promise<{ ts: Server; rs: Server; close(): Promise<void> }> {
  const e = { WORKSPACES_ROOT: root, ...env };
  const ts = await start(process.execPath, [tsEntry], e);
  const rs = await start(rustBin, [], e);
  return { ts, rs, close: async () => void (await Promise.all([ts.close(), rs.close()])) };
}

/** Same answer from both servers (parsed JSON equal, same error flag). */
async function same(s: { ts: Server; rs: Server }, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const [a, b] = await Promise.all([s.ts.call(name, args), s.rs.call(name, args)]);
  expect({ tool: name, args, isError: b.isError, json: b.json }).toEqual({ tool: name, args, isError: a.isError, json: a.json });
  return a.json;
}

suite("TypeScript and Rust servers agree", () => {
  it("announce the same server name and version", async () => {
    const { root } = makeWorkspaceN(1);
    const s = await both(root);
    try {
      expect(s.rs.info()).toMatchObject({ name: s.ts.info()!.name, version: s.ts.info()!.version });
    } finally {
      await s.close();
    }
  }, 60_000);

  it("advertise the same tools, descriptions and input constraints", async () => {
    const { root } = makeWorkspaceN(1);
    const s = await both(root);
    try {
      const norm = (tools: any[]) =>
        Object.fromEntries(
          tools.map((t) => {
            const p = t.inputSchema?.properties ?? {};
            const props = Object.fromEntries(Object.entries<any>(p).map(([k, v]) => [k, { type: v.type, minLength: v.minLength, maxLength: v.maxLength }]));
            return [t.name, { description: t.description, required: [...(t.inputSchema?.required ?? [])].sort(), props }];
          }),
        );
      expect(norm(await s.rs.tools())).toEqual(norm(await s.ts.tools()));
    } finally {
      await s.close();
    }
  }, 60_000);

  it("list_submodules, sync_status and bump_pointer give equal answers on a changing workspace", async () => {
    const { root, subs } = makeWorkspaceN(3);
    const s = await both(root);
    try {
      await same(s, "list_submodules");
      await same(s, "sync_status");
      // dirty tracked + untracked file + ahead commits in different submodules
      writeFileSync(path.join(root, subs[0]!, "a.txt"), "changed\n");
      writeFileSync(path.join(root, subs[1]!, "new.txt"), "n\n");
      addEmptyCommits(path.join(root, subs[2]!), 7);
      await same(s, "list_submodules");
      await same(s, "sync_status");
      for (const p of subs) await same(s, "bump_pointer", { path: p });
      const bump = await same(s, "bump_pointer", { path: subs[2]! });
      expect(bump).toMatchObject({ commits: 7, rewind: false });
    } finally {
      await s.close();
    }
  }, 120_000);

  it("reject the same bad input with the same message", async () => {
    const { root } = makeWorkspaceN(1);
    const s = await both(root);
    try {
      const outside = tmpDir();
      const bad: [string, Record<string, unknown>][] = [
        ["run_tests", { project: "../x" }],
        ["run_tests", { project: outside }],
        ["run_tests", { project: "mods/m0", filter: "-x" }],
        ["run_tests", { project: "mods/m0", filter: "a b" }],
        ["run_tests", { project: "nope" }],
        ["run_tests", { project: "mods/m0" }], // no runner marker in the repo
        ["bump_pointer", { path: "../x" }],
        ["bump_pointer", { path: "README.md" }],
        ["bump_pointer", { path: "nope" }],
      ];
      for (const [name, args] of bad) {
        const a = await s.ts.call(name, args);
        const b = await s.rs.call(name, args);
        expect({ name, args, isError: b.isError }).toEqual({ name, args, isError: true });
        expect(a.isError, `${name} ${JSON.stringify(args)} on the TypeScript server`).toBe(true);
        expect(b.json.error.code).toBe(a.json.error.code);
      }
    } finally {
      await s.close();
    }
  }, 120_000);

  it("get_capacity: same verdict on valid, invalid and missing files", async () => {
    const { root } = makeWorkspaceN(1);
    const dir = path.join(import.meta.dirname, "fixtures", "capacity");
    const files = ["valid-full.json", "valid-no-gpu.json", ...["invalid"].flatMap(() => ["bad-version.json"].filter((f) => existsSync(path.join(dir, "invalid", f))).map((f) => path.join("invalid", f)))];
    for (const f of files) {
      const s = await both(root, { LLM_BENCH_CAPACITY: path.join(dir, f) });
      try {
        const [a, b] = await Promise.all([s.ts.call("get_capacity"), s.rs.call("get_capacity")]);
        expect({ f, ok: b.json.ok, code: b.json.error?.code }).toEqual({ f, ok: a.json.ok, code: a.json.error?.code });
        if (a.json.ok) expect(b.json).toEqual(a.json);
      } finally {
        await s.close();
      }
    }
    const s = await both(root, { LLM_BENCH_CAPACITY: path.join(dir, "does-not-exist.json") });
    try {
      const [a, b] = await Promise.all([s.ts.call("get_capacity"), s.rs.call("get_capacity")]);
      expect(b.json).toEqual(a.json);
      expect(b.json.error.code).toBe("NOT_FOUND");
    } finally {
      await s.close();
    }
  }, 120_000);

  it("bump_pointer confirm=true only stages: the Rust server leaves HEAD alone and stages the pointer", async () => {
    const { root, subs } = makeWorkspaceN(1);
    const sub = path.join(root, subs[0]!);
    addEmptyCommits(sub, 2);
    const head = git(root, "rev-parse", "HEAD");
    const s = await both(root);
    try {
      const r = await s.rs.call("bump_pointer", { path: subs[0]!, confirm: true });
      expect(r.json).toMatchObject({ confirmed: true, changed: true, staged: true });
      expect(git(root, "rev-parse", "HEAD")).toBe(head);
      expect(git(root, "status", "--porcelain")).toMatch(new RegExp(`^M {2}${subs[0]!}`, "m"));
      const again = await s.ts.call("bump_pointer", { path: subs[0]! });
      expect(again.json).toMatchObject({ changed: false }); // the TypeScript server sees the staged pointer too
    } finally {
      await s.close();
    }
  }, 120_000);
});
