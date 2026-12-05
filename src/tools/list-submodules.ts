import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ToolContext } from "../context.js";
import { resolveInRoot } from "../paths.js";
import { GIT_CONCURRENCY, mapLimit } from "../pool.js";

export type SubmoduleState = "ok" | "modified" | "uninitialized" | "conflict";

export interface Submodule {
  name: string;
  path: string;
  url: string | null;
  branch: string | null;
  sha: string | null;
  state: SubmoduleState;
}

interface GitmodulesEntry {
  name: string;
  path: string;
  url: string | null;
  branch: string | null;
}

export function parseGitmodules(text: string): GitmodulesEntry[] {
  const out: GitmodulesEntry[] = [];
  let cur: Record<string, string> | null = null;
  let name = "";
  const flush = (): void => {
    if (cur?.path) out.push({ name, path: cur.path, url: cur.url ?? null, branch: cur.branch ?? null });
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const sec = /^\[submodule\s+"(.*)"\]$/.exec(line);
    if (sec) {
      flush();
      name = sec[1] as string;
      cur = {};
      continue;
    }
    const kv = /^([\w-]+)\s*=\s*(.*)$/.exec(line);
    if (kv && cur) cur[(kv[1] as string).toLowerCase()] = kv[2] as string;
  }
  flush();
  return out;
}

export function readGitmodules(root: string): GitmodulesEntry[] {
  const file = path.join(root, ".gitmodules");
  return existsSync(file) ? parseGitmodules(readFileSync(file, "utf8")) : [];
}

const ZERO_SHA = "0".repeat(40);

/** What the root repo records for one .gitmodules entry (one `git ls-files --stage` for all of them). */
export interface RecordedSubmodule extends GitmodulesEntry {
  /** Commit recorded in the root index (gitlink), null when the path is not a gitlink. */
  recorded: string | null;
  /** Gitlink has unmerged index stages. */
  conflict: boolean;
  /** Absolute path when it resolves inside the root, else null. */
  abs: string | null;
  /** Submodule working tree has its own .git (file or dir). */
  populated: boolean;
}

export async function readRecorded(ctx: ToolContext): Promise<RecordedSubmodule[]> {
  const entries = readGitmodules(ctx.root);
  if (entries.length === 0) return [];
  const resolved = entries.map((e) => {
    try {
      return resolveInRoot(ctx.root, e.path);
    } catch {
      return null;
    }
  });
  const paths = entries.filter((_, i) => resolved[i] !== null).map((e) => e.path);
  const recorded = new Map<string, { sha: string; conflict: boolean }>();
  if (paths.length > 0) {
    // -z: NUL-separated and unquoted, so paths with non-ASCII characters or spaces are not octal-escaped
    const r = await ctx.run("git", ["ls-files", "--stage", "-z", "--", ...paths], { cwd: ctx.root, timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(`git ls-files failed: ${r.stderr.trim()}`);
    for (const line of r.stdout.split("\0")) {
      const m = /^160000 ([0-9a-f]{40}) (\d)\t(.+)$/.exec(line);
      if (!m) continue;
      const cur = recorded.get(m[3] as string);
      recorded.set(m[3] as string, { sha: cur?.sha ?? (m[1] as string), conflict: (cur?.conflict ?? false) || m[2] !== "0" });
    }
  }
  return entries.map((e, i) => {
    const abs = resolved[i] ?? null;
    const rec = recorded.get(e.path);
    return { ...e, recorded: rec?.sha ?? null, conflict: rec?.conflict ?? false, abs, populated: abs !== null && existsSync(path.join(abs, ".git")) };
  });
}

/** Same semantics as the flags of `git submodule status`: ' ' ok, '+' HEAD differs, '-' not initialized, 'U' conflict. */
export function deriveState(r: RecordedSubmodule, head: string | null): { sha: string | null; state: SubmoduleState } {
  if (r.recorded === null) return { sha: null, state: "uninitialized" };
  if (r.conflict) return { sha: ZERO_SHA, state: "conflict" };
  if (!r.populated || head === null) return { sha: r.recorded, state: "uninitialized" };
  return { sha: head, state: head === r.recorded ? "ok" : "modified" };
}

export function toSubmodule(r: RecordedSubmodule, head: string | null): Submodule {
  const { sha, state } = deriveState(r, head);
  return { name: r.name, path: r.path, url: r.url, branch: r.branch, sha, state };
}

export async function listSubmodules(ctx: ToolContext): Promise<Submodule[]> {
  const recs = await readRecorded(ctx);
  const heads = await mapLimit(recs, GIT_CONCURRENCY, async (r) => {
    if (!r.populated || r.abs === null || r.recorded === null || r.conflict) return null;
    const h = await ctx.run("git", ["rev-parse", "HEAD"], { cwd: r.abs, timeoutMs: 30_000 });
    return h.code === 0 ? h.stdout.trim() : null;
  });
  return recs.map((r, i) => toSubmodule(r, heads[i] ?? null));
}
