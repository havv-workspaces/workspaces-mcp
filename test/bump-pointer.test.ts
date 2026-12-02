import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runAllowed } from "../src/exec.js";
import { bumpPointer } from "../src/tools/bump-pointer.js";
import { git, makeWorkspace, tmpDir } from "./helpers.js";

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
