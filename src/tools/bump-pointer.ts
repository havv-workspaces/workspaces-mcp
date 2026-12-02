import path from "node:path";
import type { ToolContext } from "../context.js";
import { resolveInRoot } from "../paths.js";
import { listSubmodules } from "./list-submodules.js";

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
  submoduleDirty: boolean;
  plannedCommand: string;
  diff: string;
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
  const dirty = await ctx.run("git", ["status", "--porcelain"], subOpts);
  const diff = await ctx.run("git", ["diff", "--submodule=log", "--", rel], opts);

  const changed = from !== to;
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
    submoduleDirty: dirty.stdout.trim().length > 0,
    plannedCommand: `git add -- ${rel}`,
    diff: diff.stdout,
  };
}
