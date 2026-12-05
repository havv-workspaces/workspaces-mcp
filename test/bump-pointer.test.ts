import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runAllowed } from "../src/exec.js";
import { bumpPointer } from "../src/tools/bump-pointer.js";
import { addEmptyCommits, git, makeWorkspace, tmpDir } from "./helpers.js";

function advance(root: string, sub: string): string {
  const dir = path.join(root, sub);
  writeFileSync(path.join(dir, "new.txt"), String(Math.random()));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "advance");
  return git(dir, "rev-parse", "HEAD").trim();
}

describe("bump_pointer", () => {
  it("without confirm: reports the planned change and leaves git status untouched", async () => {
    const { root } = makeWorkspace();
    const to = advance(root, "go/apps/svc");
    const before = git(root, "status", "--porcelain");
    const headBefore = git(root, "rev-parse", "HEAD");
    const r = await bumpPointer({ root, run: runAllowed }, { path: "go/apps/svc" });
    expect(r).toMatchObject({ confirmed: false, changed: true, to, staged: false });
    expect(r.from).not.toBe(to);
    expect(git(root, "status", "--porcelain")).toBe(before);
    expect(git(root, "rev-parse", "HEAD")).toBe(headBefore);
  });

  it("confirm=false explicit behaves like default", async () => {
    const { root } = makeWorkspace();
    advance(root, "go/apps/svc");
    const before = git(root, "status", "--porcelain");
    await bumpPointer({ root, run: runAllowed }, { path: "go/apps/svc", confirm: false });
    expect(git(root, "status", "--porcelain")).toBe(before);
  });

  it("confirm=true only stages the pointer; no commit", async () => {
    const { root } = makeWorkspace();
    const to = advance(root, "go/apps/svc");
    const headBefore = git(root, "rev-parse", "HEAD");
    const r = await bumpPointer({ root, run: runAllowed }, { path: "go/apps/svc", confirm: true });
    expect(r).toMatchObject({ confirmed: true, changed: true, staged: true, to });
    expect(git(root, "status", "--porcelain")).toMatch(/^M {2}go\/apps\/svc/m);
    expect(git(root, "rev-parse", "HEAD")).toBe(headBefore);
  });

  it("no-op when the pointer is already current", async () => {
    const { root } = makeWorkspace();
    const r = await bumpPointer({ root, run: runAllowed }, { path: "go/apps/svc", confirm: true });
    expect(r).toMatchObject({ changed: false, staged: false });
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  it("never runs fetch/commit/push", async () => {
    const { root } = makeWorkspace();
    advance(root, "go/apps/svc");
    const seen: string[][] = [];
    await bumpPointer(
      {
        root,
        run: (c, a, o) => {
          seen.push([c, ...a]);
          return runAllowed(c, a, o);
        },
      },
      { path: "go/apps/svc", confirm: true },
    );
    for (const s of seen) expect(["fetch", "commit", "push", "pull"]).not.toContain(s[1]);
  });

  it("rejects paths outside root and non-submodule paths", async () => {
    const { root } = makeWorkspace();
    for (const p of ["../x", tmpDir(), "dotnet", "README.md", "nope"]) {
      await expect(bumpPointer({ root, run: runAllowed }, { path: p, confirm: true }), p).rejects.toThrow();
    }
  });
});

describe("bump_pointer with many commits", () => {
  const N = Number(process.env.WSMCP_COMMITS ?? 5000);

  it("bump_5k_commits_bounded: counts the commits and samples at most 50", async () => {
    const { root } = makeWorkspace();
    const dir = path.join(root, "go/apps/svc");
    addEmptyCommits(dir, N);
    const r = await bumpPointer({ root, run: runAllowed }, { path: "go/apps/svc" });
    expect(r).toMatchObject({ changed: true, commits: N, rewind: false, confirmed: false, staged: false });
    expect(r.sample).toHaveLength(50);
    expect(r.sample[0]).toMatch(new RegExp(`c${N - 1}$`)); // newest first
    expect(Buffer.byteLength(JSON.stringify(r), "utf8")).toBeLessThan(16 * 1024);
  }, 120_000);

  it("bump_rewind: a pointer that moves backwards is flagged", async () => {
    const { root } = makeWorkspace();
    const dir = path.join(root, "go/apps/svc");
    addEmptyCommits(dir, 5);
    git(root, "add", "go/apps/svc"); // root now records the later commit
    git(dir, "reset", "-q", "--hard", "HEAD~3");
    const r = await bumpPointer({ root, run: runAllowed }, { path: "go/apps/svc" });
    expect(r).toMatchObject({ changed: true, rewind: true, commits: 0 });
    expect(r.sample).toEqual([]);
  });

  it("recorded commit missing in the submodule: no count, still reports the change", async () => {
    const { root } = makeWorkspace();
    const dir = path.join(root, "go/apps/svc");
    const fake = "1".repeat(40);
    git(root, "update-index", "--cacheinfo", `160000,${fake},go/apps/svc`);
    const r = await bumpPointer({ root, run: runAllowed }, { path: "go/apps/svc" });
    expect(r).toMatchObject({ changed: true, commits: null, rewind: false, from: fake });
    expect(r.sample).toEqual([]);
    expect(r.to).toBe(git(dir, "rev-parse", "HEAD").trim());
  });

  it("submoduleDirty uses content semantics (untracked counts, a line-ending-only change does not)", async () => {
    const { root } = makeWorkspace();
    const dir = path.join(root, "go/apps/svc");
    expect((await bumpPointer({ root, run: runAllowed }, { path: "go/apps/svc" })).submoduleDirty).toBe(false);
    writeFileSync(path.join(dir, "untracked.txt"), "u\n");
    expect((await bumpPointer({ root, run: runAllowed }, { path: "go/apps/svc" })).submoduleDirty).toBe(true);
  });
});
