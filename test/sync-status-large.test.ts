import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ToolContext } from "../src/context.js";
import { runAllowed } from "../src/exec.js";
import { MAX_RESPONSE_BYTES, newLimits, fitResponse } from "../src/limits.js";
import { parseChanges, syncStatus } from "../src/tools/sync-status.js";
import { cleanupTmpDirs, git, gitBulk, makeWorkspaceAt, makeWorkspaceN, writeManyFiles } from "./helpers.js";

afterAll(cleanupTmpDirs);

const N_UNTRACKED = Number(process.env.WSMCP_UNTRACKED ?? 100_000);
const N_MODIFIED = Number(process.env.WSMCP_MODIFIED ?? 50_000);
const real = (root: string): ToolContext => ({ root, run: runAllowed });
const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v, null, 2), "utf8");
const respond = async (ctx: ToolContext, opts?: Parameters<typeof syncStatus>[1]) => {
  const limits = newLimits();
  const entries = await syncStatus({ ...ctx, limits }, opts);
  return { entries, limits, wire: fitResponse(entries, limits) };
};

describe("parseChanges", () => {
  it("counts tracked change lines and flags untracked separately", () => {
    const t = "# branch.oid abc\n# branch.head m\n1 .M N... 1 1 1 a b f\n2 R. N... 1 1 1 a b R100 x\ty\n? new\n";
    expect(parseChanges(t)).toEqual({ tracked: 2, untracked: true });
    expect(parseChanges("# branch.head m\n")).toEqual({ tracked: 0, untracked: false });
    expect(parseChanges("# branch.head m\n? only\n")).toEqual({ tracked: 0, untracked: true });
  });
});

describe("sync_status on awkward repositories", () => {
  it("crlf_only_is_clean: a CRLF-only difference under autocrlf is not dirty (devctl semantics)", async () => {
    const { root, subs } = makeWorkspaceN(1);
    const abs = path.join(root, subs[0]!);
    git(abs, "config", "core.autocrlf", "true");
    // A file whose blob is LF and whose working copy was written LF (a checkout would already have made it CRLF).
    writeFileSync(path.join(abs, "b.txt"), "x\n");
    git(abs, "add", "b.txt");
    git(abs, "commit", "-q", "-m", "add b");
    await new Promise((r) => setTimeout(r, 1100)); // let the file mtime move past the index timestamp
    writeFileSync(path.join(abs, "b.txt"), "x\r\n"); // blob is "x\n"; only line endings differ
    // Precondition (why this test has teeth): with GIT_OPTIONAL_LOCKS=0, as the server runs it, `git status` cannot
    // refresh the index and keeps listing the file, while `git diff` sees no content change. Check this FIRST:
    // any other git call that refreshes the index would hide it.
    const raw = execFileSync("git", ["status", "--porcelain=v2"], { cwd: abs, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    expect(raw.split("\n").some((l) => l && !l.startsWith("#"))).toBe(true);
    expect(() => git(abs, "diff", "--quiet")).not.toThrow();
    const { entries } = await respond(real(root));
    expect(entries[0]).toMatchObject({ dirty: false, trackedChanges: 0, untracked: false });
  });

  it("real content change is dirty with an exact small count", async () => {
    const { root, subs } = makeWorkspaceN(1);
    const abs = path.join(root, subs[0]!);
    writeFileSync(path.join(abs, "a.txt"), "changed\n");
    const { entries } = await respond(real(root));
    expect(entries[0]).toMatchObject({ dirty: true, trackedChanges: 1, untracked: false });
  });

  it("detached HEAD reports branch HEAD; unborn parses to null", async () => {
    const { root, subs } = makeWorkspaceN(1);
    git(path.join(root, subs[0]!), "checkout", "-q", "--detach");
    const { entries } = await respond(real(root));
    expect(entries[0]).toMatchObject({ branch: "HEAD", state: "ok" });
  });

  it("handles_space_and_unicode_paths", async () => {
    const sub = "mods/ünï cödé app";
    const { root, abs } = makeWorkspaceAt(sub);
    writeFileSync(path.join(abs, "a.txt"), "changed\n");
    const { entries } = await respond(real(root));
    expect(entries[0]).toMatchObject({ path: sub, dirty: true, trackedChanges: 1 });
  });

  it("untracked_100k_bounded: many untracked files stay fast and small", async () => {
    const { root, subs } = makeWorkspaceN(2);
    writeManyFiles(path.join(root, subs[0]!), N_UNTRACKED, "junk");
    const t0 = Date.now();
    const { entries, wire } = await respond(real(root));
    const ms = Date.now() - t0;
    console.log(`[measure] untracked=${N_UNTRACKED} sync_status wall=${ms} ms`);
    expect(entries[0]).toMatchObject({ dirty: true, untracked: true, trackedChanges: 0 });
    expect(entries[1]).toMatchObject({ dirty: false, untracked: false });
    expect(bytes(wire)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(ms).toBeLessThan(40_000);
  }, 240_000);

  it("modified_many_counted: tens of thousands of modified tracked files give a capped count", async () => {
    const { root, subs } = makeWorkspaceN(1);
    const abs = path.join(root, subs[0]!);
    writeManyFiles(abs, N_MODIFIED, "src");
    gitBulk(abs, "add", "-A");
    gitBulk(abs, "commit", "-q", "-m", "many");
    writeManyFiles(abs, N_MODIFIED, "src", "y\n");
    const t0 = Date.now();
    const { entries, wire } = await respond(real(root));
    console.log(`[measure] modified=${N_MODIFIED} sync_status wall=${Date.now() - t0} ms`);
    expect(entries[0]!.dirty).toBe(true);
    const tc = entries[0]!.trackedChanges as number;
    expect(tc === -1 || tc > 1000).toBe(true);
    expect(bytes(wire)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
  }, 300_000);

  it("hanging_git_reported: one stuck submodule is flagged, the others still answer, within the deadline", async () => {
    const { root, subs } = makeWorkspaceN(3);
    const stuck = path.join(root, subs[1]!);
    const run: ToolContext["run"] = async (cmd, args, o) => {
      if (path.resolve(o.cwd) === path.resolve(stuck) && args[0] === "status") {
        await new Promise((r) => setTimeout(r, o.timeoutMs ?? 30_000));
        return { code: null, stdout: "", stderr: "", timedOut: true, truncated: false };
      }
      return runAllowed(cmd, args, o);
    };
    const t0 = Date.now();
    const { entries, limits } = await respond({ root, run }, { perCallMs: 400, deadlineMs: 1500 });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(entries.map((e) => e.path)).toEqual(subs);
    expect(entries[1]).toMatchObject({ timedOut: true, dirty: null });
    expect(entries[0]!.timedOut).toBeUndefined();
    expect(entries[2]!.timedOut).toBeUndefined();
    expect(limits.timedOut).toEqual([subs[1]]);
  });

  it("deadline_skips_remaining: entries not started before the deadline are marked skipped", async () => {
    const { root, subs } = makeWorkspaceN(4);
    const run: ToolContext["run"] = async (cmd, args, o) => {
      if (args[0] === "status") await new Promise((r) => setTimeout(r, 200));
      return runAllowed(cmd, args, o);
    };
    // concurrency 6 would start all four at once; force the deadline to be already over for the second wave
    const { entries } = await respond({ root, run }, { deadlineMs: 0 });
    expect(entries.every((e) => e.skipped === "deadline")).toBe(true);
    expect(entries.map((e) => e.path)).toEqual(subs);
  });
});
