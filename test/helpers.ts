import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** Temp dirs created by this test file; only these are ever removed (never a name-pattern sweep). */
const created = new Set<string>();

export function tmpDir(prefix = "wsmcp-"): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  created.add(dir);
  return dir;
}

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;

/** Remove every dir made by tmpDir() in this file (retries for locked / read-only .git files on Windows). */
export async function cleanupTmpDirs(): Promise<void> {
  const dirs = [...created];
  created.clear();
  await Promise.all(dirs.map((d) => rm(d, RM_OPTS).catch(() => undefined)));
}

/** Dirs from tmpDir() that still exist (leak check). */
export function leakedTmpDirs(): string[] {
  return [...created].filter((d) => existsSync(d));
}

// Last-resort sync cleanup if the worker exits before afterAll ran (e.g. aborted run).
process.on("exit", () => {
  for (const d of created) {
    try {
      rmSync(d, RM_OPTS);
    } catch {
      /* best effort */
    }
  }
});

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
