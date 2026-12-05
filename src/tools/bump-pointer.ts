import path from "node:path";
import type { ToolContext } from "../context.js";
import { resolveInRoot } from "../paths.js";
import { listSubmodules } from "./list-submodules.js";
import { dirtyState } from "./sync-status.js";

/** At most this many commits are listed in `sample`. */
export const SAMPLE_COMMITS = 50;

export interface BumpInput {
  path: string;
  /** Default false: report only. true: `git add -- <path>` (no commit, fetch or push). */
  confirm?: boolean | undefined;
}

export interface BumpResult {
  path: string;
  confirmed: boolean;
  /** Commit recorded in the root index/HEAD. */
  from: string | null;
  /** Current HEAD of the submodule working tree. */
  to: string;
  changed: boolean;
  staged: boolean;
  /** Work tree has content changes or untracked files (same definition as sync_status); null when git could not tell. */
  submoduleDirty: boolean | null;
  plannedCommand: string;
  /** One-line summary of the pointer change (`git diff --submodule=short`). */
  diff: string;
  /** Commits in from..to (how far the pointer moves forward); null when from is unknown or not in the submodule. */
  commits: number | null;
  /** The new commit is behind or beside the recorded one: some recorded commits are not reachable from it. */
  rewind: boolean;
  /** Newest commits of from..to as `<sha> <subject>` lines, at most SAMPLE_COMMITS (50). */
  sample: string[];
}

/** Prepare (dry-run) or stage a submodule pointer bump in the root repo. Never commits or pushes. */
export async function bumpPointer(ctx: ToolContext, input: BumpInput): Promise<BumpResult> {
  const abs = resolveInRoot(ctx.root, input.path);
  const rel = path.relative(ctx.root, abs).split(path.sep).join("/");
  const subs = await listSubmodules(ctx);
  const sub = subs.find((s) => s.path === rel);
  if (!sub) throw new Error(`Not a submodule path: ${input.path} (see list_submodules)`);
  if (sub.state === "uninitialized") throw new Error(`Submodule is not initialized: ${rel}`);

  const opts = { cwd: ctx.root, timeoutMs: 30_000 };
  const subOpts = { cwd: abs, timeoutMs: 30_000 };
  const head = await ctx.run("git", ["rev-parse", "HEAD"], subOpts);
  if (head.code !== 0) throw new Error(`Cannot read submodule HEAD: ${head.stderr.trim()}`);
  const to = head.stdout.trim();
  const idx = await ctx.run("git", ["ls-files", "--stage", "--", rel], opts);
  const from = /^160000 ([0-9a-f]{40})/.exec(idx.stdout)?.[1] ?? null;
  const dirty = await dirtyState(ctx, abs);
  const diff = await ctx.run("git", ["diff", "--submodule=short", "--", rel], { ...opts, maxOutputBytes: 8 * 1024 });

  const changed = from !== to;
  let commits: number | null = null;
  let rewind = false;
  let sample: string[] = [];
  if (changed && from !== null) {
    const fwd = await ctx.run("git", ["rev-list", "--count", `${from}..${to}`], subOpts);
    const back = await ctx.run("git", ["rev-list", "--count", `${to}..${from}`], subOpts);
    if (fwd.code === 0 && back.code === 0) {
      commits = Number(fwd.stdout.trim());
      rewind = Number(back.stdout.trim()) > 0;
      if (commits > 0) {
        const log = await ctx.run("git", ["log", "--oneline", `-n${SAMPLE_COMMITS}`, `${from}..${to}`], { ...subOpts, maxOutputBytes: 32 * 1024 });
        if (log.code === 0) sample = log.stdout.split(/\r?\n/).filter((l) => l !== "").slice(0, SAMPLE_COMMITS);
      }
    }
  }
  const confirm = input.confirm === true;
  let staged = false;
  if (confirm && changed) {
    const add = await ctx.run("git", ["add", "--", rel], opts);
    if (add.code !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`);
    staged = true;
  }
  return {
    path: rel,
    confirmed: confirm,
    from,
    to,
    changed,
    staged,
    submoduleDirty: dirty.dirty,
    plannedCommand: `git add -- ${rel}`,
    diff: diff.stdout.trim(),
    commits,
    rewind,
    sample,
  };
}
