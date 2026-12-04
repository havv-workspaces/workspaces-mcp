import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function tmpDir(prefix = "wsmcp-"): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args],
    { cwd, encoding: "utf8" },
  );
}

export function initRepo(dir: string, file = "a.txt"): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, file), "1\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
}

/** Temp root repo with submodules `dotnet/apps/api` and `go/apps/svc` (local file remotes). */
export function makeWorkspace(): { root: string; subs: string[] } {
  const base = tmpDir();
  const root = path.join(base, "root");
  initRepo(root, "README.md");
  const subs = ["dotnet/apps/api", "go/apps/svc"];
  for (const s of subs) {
    const remote = path.join(base, "remotes", s.replace(/\//g, "_"));
    initRepo(remote);
    git(root, "submodule", "add", "-q", remote, s);
  }
  git(root, "commit", "-q", "-m", "add subs");
  return { root, subs };
}

export function gitInput(cwd: string, input: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, input, encoding: "utf8" });
}

/** Temp root repo with `n` submodules `mods/m0..m{n-1}`. */
export function makeWorkspaceN(n: number): { root: string; subs: string[] } {
  const base = tmpDir();
  const root = path.join(base, "root");
  initRepo(root, "README.md");
  const subs: string[] = [];
  for (let i = 0; i < n; i++) {
    const s = `mods/m${i}`;
    const remote = path.join(base, "remotes", `m${i}`);
    initRepo(remote);
    git(root, "submodule", "add", "-q", remote, s);
    subs.push(s);
  }
  git(root, "commit", "-q", "-m", "add subs");
  return { root, subs };
}
