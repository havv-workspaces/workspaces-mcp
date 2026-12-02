import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Runner } from "../src/exec.js";
import { runAllowed } from "../src/exec.js";
import { runTests } from "../src/tools/run-tests.js";
import { makeWorkspace, tmpDir } from "./helpers.js";

function recorder(code = 0): { run: Runner; calls: { command: string; args: string[]; cwd: string }[] } {
  const calls: { command: string; args: string[]; cwd: string }[] = [];
  const run: Runner = async (command, args, opts) => {
    if (command === "git") return runAllowed(command, args, opts);
    calls.push({ command, args, cwd: opts.cwd });
    return { code, stdout: "out", stderr: "", timedOut: false, truncated: false };
  };
  return { run, calls };
}

describe("run_tests", () => {
  it("detects dotnet and go and builds fixed commands", async () => {
    const { root } = makeWorkspace();
    const cases: [string, string, string, string[]][] = [
      ["dotnet/apps/api", "api.csproj", "dotnet", ["test", "--nologo"]],
      ["go/apps/svc", "go.mod", "go", ["test", "./..."]],
    ];
    for (const [proj, marker, cmd, args] of cases) {
      writeFileSync(path.join(root, proj, marker), "");
      const rec = recorder();
      const r = await runTests({ root, run: rec.run }, { project: proj });
      expect(r.ok).toBe(true);
      expect(rec.calls[0]).toMatchObject({ command: cmd, args });
      expect(rec.calls[0]?.cwd).toBe(path.join(root, proj));
    }
  });

  it("passes filter in allowed form", async () => {
    const { root } = makeWorkspace();
    writeFileSync(path.join(root, "go/apps/svc/go.mod"), "");
    const rec = recorder();
    await runTests({ root, run: rec.run }, { project: "go/apps/svc", filter: "TestFoo" });
    expect(rec.calls[0]?.args).toEqual(["test", "./...", "-run", "TestFoo"]);
    writeFileSync(path.join(root, "dotnet/apps/api/package.json"), "{}");
    await runTests({ root, run: rec.run }, { project: "dotnet/apps/api", filter: "my-test" });
    expect(rec.calls[1]).toMatchObject({ command: "pnpm", args: ["test", "--", "-t", "my-test"] });
  });

  it("reports failure exit code", async () => {
    const { root } = makeWorkspace();
    writeFileSync(path.join(root, "go/apps/svc/go.mod"), "");
    const r = await runTests({ root, run: recorder(1).run }, { project: "go/apps/svc" });
    expect(r).toMatchObject({ ok: true, passed: false, exitCode: 1 });
  });

  it("rejects ../, outside absolute, unknown project and non-submodule dirs", async () => {
    const { root } = makeWorkspace();
    const rec = recorder();
    const ctx = { root, run: rec.run };
    for (const p of ["../x", "go/apps/svc/../../../..", tmpDir(), "nope/none", "dotnet", "."]) {
      await expect(runTests(ctx, { project: p }), p).rejects.toThrow();
    }
    expect(rec.calls).toHaveLength(0);
  });

  it("rejects symlink escaping root", async () => {
    const { root } = makeWorkspace();
    const outside = tmpDir();
    try {
      symlinkSync(outside, path.join(root, "evil"), "junction");
    } catch {
      return;
    }
    await expect(runTests({ root, run: recorder().run }, { project: "evil" })).rejects.toThrow();
  });

  it("rejects unsafe filters (never reaches the runner)", async () => {
    const { root } = makeWorkspace();
    writeFileSync(path.join(root, "go/apps/svc/go.mod"), "");
    const rec = recorder();
    for (const f of ["-exec=evil", "a;b", "$(x)", "--eval x", "a\nb"]) {
      await expect(runTests({ root, run: rec.run }, { project: "go/apps/svc", filter: f }), f).rejects.toThrow();
    }
    expect(rec.calls).toHaveLength(0);
  });

  it("fails clearly when no test runner is detected", async () => {
    const { root } = makeWorkspace();
    mkdirSync(path.join(root, "go/apps/svc/sub"), { recursive: true });
    await expect(runTests({ root, run: recorder().run }, { project: "go/apps/svc" })).rejects.toThrow(/runner/i);
  });

  it("real runner path: allowlist still applies", async () => {
    const { root } = makeWorkspace();
    writeFileSync(path.join(root, "go/apps/svc/go.mod"), "");
    await expect(runTests({ root, run: runAllowed }, { project: "go/apps/svc", filter: "-exec" })).rejects.toThrow();
  });
});
