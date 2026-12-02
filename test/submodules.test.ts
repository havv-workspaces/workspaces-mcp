import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runAllowed } from "../src/exec.js";
import { listSubmodules } from "../src/tools/list-submodules.js";
import { syncStatus } from "../src/tools/sync-status.js";
import { git, makeWorkspace } from "./helpers.js";

describe("list_submodules", () => {
  it("lists submodules from .gitmodules with sha and state", async () => {
    const { root } = makeWorkspace();
    const list = await listSubmodules({ root, run: runAllowed });
    expect(list.map((s) => s.path).sort()).toEqual(["dotnet/apps/api", "go/apps/svc"]);
    for (const s of list) {
      expect(s.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(s.state).toBe("ok");
      expect(s.url).toBeTruthy();
    }
  });

  it("marks uninitialized and modified submodules", async () => {
    const { root } = makeWorkspace();
    const sub = path.join(root, "go/apps/svc");
    writeFileSync(path.join(sub, "b.txt"), "2\n");
    git(sub, "add", "-A");
    git(sub, "commit", "-q", "-m", "second");
    const list = await listSubmodules({ root, run: runAllowed });
    expect(list.find((s) => s.path === "go/apps/svc")?.state).toBe("modified");
  });

  it("returns [] when there is no .gitmodules", async () => {
    const { root } = makeWorkspace();
    const empty = path.join(root, "dotnet"); // a plain dir without .gitmodules
    expect(await listSubmodules({ root: empty, run: runAllowed })).toEqual([]);
  });
});

describe("sync_status", () => {
  it("reports branch, dirty and pointer drift", async () => {
    const { root } = makeWorkspace();
    const sub = path.join(root, "go/apps/svc");
    writeFileSync(path.join(sub, "dirty.txt"), "x");
    const res = await syncStatus({ root, run: runAllowed });
    const api = res.find((s) => s.path === "dotnet/apps/api")!;
    const svc = res.find((s) => s.path === "go/apps/svc")!;
    expect(api.branch).toBe("main");
    expect(api.dirty).toBe(false);
    expect(api.pointerDrift).toBe(false);
    expect(svc.dirty).toBe(true);
    expect(api.ahead).toBe(0);
  });

  it("detects pointer drift after a new commit in the submodule", async () => {
    const { root } = makeWorkspace();
    const sub = path.join(root, "dotnet/apps/api");
    writeFileSync(path.join(sub, "c.txt"), "3");
    git(sub, "add", "-A");
    git(sub, "commit", "-q", "-m", "c");
    const res = await syncStatus({ root, run: runAllowed });
    const api = res.find((s) => s.path === "dotnet/apps/api")!;
    expect(api.pointerDrift).toBe(true);
    expect(api.ahead).toBe(1);
    expect(api.behind).toBe(0);
  });
});
