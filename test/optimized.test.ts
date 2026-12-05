import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runAllowed, type Runner } from "../src/exec.js";
import { GIT_CONCURRENCY, mapLimit } from "../src/pool.js";
import { listSubmodules } from "../src/tools/list-submodules.js";
import { parsePorcelainV2, syncStatus } from "../src/tools/sync-status.js";
import { git, gitInput, makeWorkspace, makeWorkspaceN, tmpDir } from "./helpers.js";
import { legacyListSubmodules, legacySyncStatus } from "./legacy.js";

const OID = "a".repeat(40);

describe("parsePorcelainV2", () => {
  it("parses branch with upstream, ahead/behind and changes", () => {
    const t = [
      `# branch.oid ${OID}`,
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +2 -3",
      "1 .M N... 100644 100644 100644 aaa bbb file.txt",
      "? new.txt",
      "",
    ].join("\n");
    expect(parsePorcelainV2(t)).toEqual({ branch: "main", head: OID, upstream: "origin/main", ahead: 2, behind: 3, dirty: true });
  });
  it("clean branch with ab +0 -0", () => {
    const t = `# branch.oid ${OID}\n# branch.head dev\n# branch.upstream origin/dev\n# branch.ab +0 -0\n`;
    expect(parsePorcelainV2(t)).toMatchObject({ branch: "dev", ahead: 0, behind: 0, dirty: false });
  });
  it("no upstream: ahead/behind null", () => {
    const t = `# branch.oid ${OID}\n# branch.head topic\n`;
    expect(parsePorcelainV2(t)).toMatchObject({ branch: "topic", upstream: null, ahead: null, behind: null, dirty: false });
  });
  it("detached HEAD reports branch HEAD (as rev-parse --abbrev-ref did)", () => {
    const t = `# branch.oid ${OID}\n# branch.head (detached)\n`;
    expect(parsePorcelainV2(t)).toMatchObject({ branch: "HEAD", head: OID });
  });
  it("unborn branch: head and branch null", () => {
    expect(parsePorcelainV2("# branch.oid (initial)\n# branch.head main\n")).toMatchObject({ branch: null, head: null });
  });
  it("untracked only is dirty; unmerged/renamed entries are dirty", () => {
    expect(parsePorcelainV2(`# branch.oid ${OID}\n# branch.head m\n? x\n`).dirty).toBe(true);
    expect(parsePorcelainV2(`# branch.oid ${OID}\n# branch.head m\nu UU N... 1 1 1 1 a b c\n`).dirty).toBe(true);
    expect(parsePorcelainV2(`# branch.oid ${OID}\n# branch.head m\n2 R. N... 1 1 1 a b R100 x\ty\n`).dirty).toBe(true);
  });
  it("upstream gone: no ab line -> null", () => {
    const t = `# branch.oid ${OID}\n# branch.head m\n# branch.upstream origin/m\n`;
    expect(parsePorcelainV2(t)).toMatchObject({ upstream: "origin/m", ahead: null, behind: null });
  });
});

describe("mapLimit", () => {
  it("never exceeds the limit and keeps order", async () => {
    let cur = 0;
    let max = 0;
    const items = Array.from({ length: 20 }, (_, i) => i);
    const out = await mapLimit(items, 6, async (i) => {
      cur++;
      max = Math.max(max, cur);
      await new Promise((r) => setTimeout(r, (20 - i) % 5));
      cur--;
      return i * 2;
    });
    expect(max).toBeLessThanOrEqual(6);
    expect(max).toBeGreaterThan(1);
    expect(out).toEqual(items.map((i) => i * 2));
  });
  it("handles empty input", async () => {
    expect(await mapLimit([], 6, async (x) => x)).toEqual([]);
  });
});

function counting(): { run: Runner; stats: { max: number; calls: string[] } } {
  const stats = { max: 0, calls: [] as string[] };
  let cur = 0;
  const run: Runner = async (c, a, o) => {
    stats.calls.push(`${c} ${a.join(" ")}`);
    cur++;
    stats.max = Math.max(stats.max, cur);
    try {
      return await runAllowed(c, a, o);
    } finally {
      cur--;
    }
  };
  return { run, stats };
}

describe("concurrency and command count", () => {
  it("is capped at GIT_CONCURRENCY, keeps .gitmodules order, uses one status per submodule", async () => {
    expect(GIT_CONCURRENCY).toBe(6);
    const { root, subs } = makeWorkspaceN(10);
    const { run, stats } = counting();
    const res = await syncStatus({ root, run });
    expect(res.map((r) => r.path)).toEqual(subs);
    expect(stats.max).toBeLessThanOrEqual(GIT_CONCURRENCY);
    expect(stats.calls.filter((c) => c.startsWith("git status --porcelain=v2 --branch"))).toHaveLength(10);
    expect(stats.calls.some((c) => c.includes("submodule"))).toBe(false);
    expect(stats.calls.some((c) => /fetch|push|pull/.test(c))).toBe(false);
    expect(stats.calls).toHaveLength(11); // 1 ls-files + 10 status

    const c2 = counting();
    const list = await listSubmodules({ root, run: c2.run });
    expect(list.map((r) => r.path)).toEqual(subs);
    expect(c2.stats.max).toBeLessThanOrEqual(GIT_CONCURRENCY);
    expect(c2.stats.calls).toHaveLength(11); // 1 ls-files + 10 rev-parse
  });
});

async function same(root: string): Promise<void> {
  const ctx = { root, run: runAllowed };
  expect(await listSubmodules(ctx)).toEqual(await legacyListSubmodules(ctx));
  // The legacy reference only knows the original fields; the new bounded fields (trackedChanges, untracked,
  // timedOut, skipped) are covered by sync-status-large.test.ts.
  const legacy = await legacySyncStatus(ctx);
  const now = await syncStatus(ctx);
  const strip = <T extends { trackedChanges?: unknown; untracked?: unknown }>({ trackedChanges: _t, untracked: _u, ...rest }: T) => rest;
  expect(now.map(strip)).toEqual(legacy.map(strip));
}

describe("equivalence with the pre-optimization implementation", () => {
  it("clean workspace", async () => {
    await same(makeWorkspace().root);
  });

  it("modified pointer, dirty, untracked, detached, no upstream, ahead/behind", async () => {
    const { root } = makeWorkspaceN(5);
    const p = (i: number): string => path.join(root, `mods/m${i}`);
    // m0: new commit (pointer drift + ahead)
    writeFileSync(path.join(p(0), "x.txt"), "x");
    git(p(0), "add", "-A");
    git(p(0), "commit", "-q", "-m", "x");
    // m1: dirty tracked file
    writeFileSync(path.join(p(1), "a.txt"), "changed\n");
    // m2: untracked only
    writeFileSync(path.join(p(2), "u.txt"), "u");
    // m3: detached HEAD at same commit
    git(p(3), "checkout", "-q", "--detach");
    // m4: local branch without upstream
    git(p(4), "switch", "-q", "-c", "topic");
    await same(root);
    const res = await syncStatus({ root, run: runAllowed });
    expect(res[0]).toMatchObject({ state: "modified", pointerDrift: true, ahead: 1, behind: 0 });
    expect(res[1]).toMatchObject({ dirty: true, state: "ok" });
    expect(res[2]).toMatchObject({ dirty: true });
    expect(res[3]).toMatchObject({ branch: "HEAD" });
    expect(res[4]).toMatchObject({ branch: "topic", ahead: null, behind: null });
  });

  it("behind upstream", async () => {
    const { root } = makeWorkspaceN(2);
    const sub = path.join(root, "mods/m0");
    const remote = git(sub, "remote", "get-url", "origin").trim();
    writeFileSync(path.join(remote, "r.txt"), "r");
    git(remote, "add", "-A");
    git(remote, "commit", "-q", "-m", "r");
    git(sub, "fetch", "-q");
    await same(root);
    expect((await syncStatus({ root, run: runAllowed }))[0]).toMatchObject({ ahead: 0, behind: 1 });
  });

  it("uninitialized submodules (clone without update)", async () => {
    const { root } = makeWorkspaceN(3);
    const clone = path.join(tmpDir(), "c");
    git(path.dirname(clone), "clone", "-q", root, clone);
    await same(clone);
    const res = await syncStatus({ root: clone, run: runAllowed });
    for (const r of res) expect(r).toMatchObject({ state: "uninitialized", branch: null, dirty: null });
  });

  it("submodule dir removed entirely", async () => {
    const { root } = makeWorkspaceN(2);
    rmSync(path.join(root, "mods/m1"), { recursive: true, force: true });
    mkdirSync(path.join(root, "mods/m1"));
    await same(root);
  });

  it("conflicted gitlink", async () => {
    const { root } = makeWorkspaceN(2);
    const sub = path.join(root, "mods/m0");
    const head = git(sub, "rev-parse", "HEAD").trim();
    const other = "1".repeat(40);
    gitInput(root, `0 ${"0".repeat(40)}\tmods/m0\n`, "update-index", "--index-info");
    gitInput(root, `160000 ${head} 1\tmods/m0\n160000 ${head} 2\tmods/m0\n160000 ${other} 3\tmods/m0\n`, "update-index", "--index-info");
    await same(root);
    const res = await listSubmodules({ root, run: runAllowed });
    expect(res[0]).toMatchObject({ state: "conflict" });
  });

  it("gitlink path listed in .gitmodules but not in the index", async () => {
    const { root } = makeWorkspaceN(2);
    git(root, "rm", "-q", "--cached", "mods/m1");
    await same(root);
  });
});
