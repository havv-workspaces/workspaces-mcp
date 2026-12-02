import path from "node:path";
import type { ToolContext } from "../context.js";
import { resolveInRoot } from "../paths.js";
import { listSubmodules, type SubmoduleState } from "./list-submodules.js";

export interface SyncEntry {
  path: string;
  state: SubmoduleState;
  branch: string | null;
  head: string | null;
  dirty: boolean | null;
  ahead: number | null;
  behind: number | null;
  /** Submodule HEAD differs from the commit recorded in the root repo. */
  pointerDrift: boolean;
  error?: string;
}

export async function syncStatus(ctx: ToolContext): Promise<SyncEntry[]> {
  const subs = await listSubmodules(ctx);
  const out: SyncEntry[] = [];
  for (const s of subs) {
    const base: SyncEntry = {
      path: s.path,
      state: s.state,
      branch: null,
      head: null,
      dirty: null,
      ahead: null,
      behind: null,
      pointerDrift: s.state === "modified",
    };
    if (s.state === "uninitialized") {
      out.push(base);
      continue;
    }
    try {
      const cwd = resolveInRoot(ctx.root, path.join(ctx.root, s.path));
      const opts = { cwd, timeoutMs: 30_000 };
      const br = await ctx.run("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts);
      if (br.code === 0) base.branch = br.stdout.trim();
      const hd = await ctx.run("git", ["rev-parse", "HEAD"], opts);
      if (hd.code === 0) base.head = hd.stdout.trim();
      const st = await ctx.run("git", ["status", "--porcelain"], opts);
      if (st.code === 0) base.dirty = st.stdout.trim().length > 0;
      const ab = await ctx.run("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], opts);
      if (ab.code === 0) {
        const [a, b] = ab.stdout.trim().split(/\s+/).map(Number);
        base.ahead = a ?? null;
        base.behind = b ?? null;
      }
    } catch (e) {
      base.error = (e as Error).message;
    }
    out.push(base);
  }
  return out;
}
