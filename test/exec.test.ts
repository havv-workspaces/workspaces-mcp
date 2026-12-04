import { describe, expect, it } from "vitest";
import { initRepo, tmpDir } from "./helpers.js";
import { assertAllowed, runAllowed } from "../src/exec.js";

const ok: [string, string[]][] = [
  ["git", ["status", "--porcelain=v2", "--branch"]],
  ["git", ["ls-files", "--stage", "--", "go/apps/svc", "dotnet/apps/api"]],
  ["git", ["status", "--porcelain=v1", "-b"]],
  ["git", ["submodule", "status"]],
  ["git", ["rev-parse", "--abbrev-ref", "HEAD"]],
  ["git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]],
  ["git", ["add", "--", "go/apps/svc"]],
  ["git", ["diff", "--submodule=short", "--", "go/apps/svc"]],
  ["pnpm", ["test"]],
  ["pnpm", ["test", "--", "-t", "my-test"]],
  ["dotnet", ["test", "--nologo", "--filter", "Name~Foo"]],
  ["go", ["test", "./...", "-run", "^TestFoo$"]],
  ["pytest", ["-q", "-k", "foo and not bar"]],
];
const bad: [string, string[]][] = [
  ["git", ["status", "--porcelain=v3"]],
  ["git", ["status", "--porcelain=v2", "--ignored"]],
  ["git", ["status", "--porcelain=v2", "--branch", "-z"]],
  ["git", ["status", "--porcelain=v2", "--ignore-submodules=none"]],
  ["git", ["status", "--porcelain=v2", "--no-optional-locks"]],
  ["git", ["status", "--porcelain=v2", "/etc"]],
  ["git", ["ls-files", "--others"]],
  ["git", ["ls-files", "-o", "--exclude-standard"]],
  ["git", ["ls-files", "--exclude-from=x"]],
  ["git", ["ls-files", "--with-tree=HEAD"]],
  ["git", ["ls-files", "--stage", "go/apps/svc"]],
  ["git", ["-C", "x", "status", "--porcelain=v2"]],
  ["git", ["--no-pager", "ls-files", "--stage"]],
  ["git", ["push"]],
  ["git", ["push", "origin", "main"]],
  ["git", ["-c", "core.sshCommand=evil", "status"]],
  ["git", ["status", "--exec=evil"]],
  ["git", ["submodule", "update"]],
  ["git", ["submodule", "foreach", "rm -rf ."]],
  ["git", ["add", "-A"]],
  ["git", ["add", "."]],
  ["git", ["commit", "-m", "x"]],
  ["git", ["fetch"]],
  ["git", ["diff", "--output=x"]],
  ["git", ["--git-dir=x", "status"]],
  ["pnpm", ["exec", "node"]],
  ["pnpm", ["dlx", "foo"]],
  ["pnpm", ["install"]],
  ["pnpm", ["test", "--", "--eval", "x"]],
  ["pnpm", ["test", "--", "-t", "a&calc"]],
  ["dotnet", ["run"]],
  ["dotnet", ["test", "--filter", "a; rm"]],
  ["go", ["run", "x.go"]],
  ["go", ["test", "./...", "-exec", "evil"]],
  ["pytest", ["-p", "evil"]],
  ["pytest", ["-k", "$(x)"]],
  ["rm", ["-rf", "/"]],
  ["node", ["-e", "1"]],
  ["bash", ["-c", "git push"]],
];

describe("allowlist", () => {
  for (const [c, a] of ok) it(`allows ${c} ${a.join(" ")}`, () => expect(() => assertAllowed(c, a)).not.toThrow());
  for (const [c, a] of bad) it(`rejects ${c} ${a.join(" ")}`, () => expect(() => assertAllowed(c, a)).toThrow(/not allowed/i));

  it("runAllowed refuses git push without spawning", async () => {
    await expect(runAllowed("git", ["push"], { cwd: process.cwd() })).rejects.toThrow(/not allowed/i);
  });

  it("runs an allowed command", async () => {
    const dir = tmpDir();
    initRepo(dir);
    const r = await runAllowed("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("main");
  });
});
