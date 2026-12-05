// Reference copies of the pre-optimization implementations (commit 30123aa), used to prove
// the optimized list_submodules / sync_status return identical output.
import path from "node:path";
import type { ToolContext } from "../src/context.js";
import { resolveInRoot } from "../src/paths.js";
import { readGitmodules, type Submodule, type SubmoduleState } from "../src/tools/list-submodules.js";
import type { SyncEntry } from "../src/tools/sync-status.js";

const STATE: Record<string, SubmoduleState> = { " ": "ok", "-": "uninitialized", "+": "modified", U: "conflict" };

export async function legacyListSubmodules(ctx: ToolContext): Promise<Submodule[]> {
  const entries = readGitmodules(ctx.root);
  if (entries.length === 0) return [];
  const r = await ctx.run("git", ["submodule", "status"], { cwd: ctx.root, timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`git submodule status failed: ${r.stderr.trim()}`);
  const byPath = new Map<string, { sha: string; state: SubmoduleState }>();
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^([ +\-U])([0-9a-f]{40})\s+(\S+)/.exec(line);
    if (m) byPath.set(m[3] as string, { sha: m[2] as string, state: STATE[m[1] as string] ?? "ok" });
  }
  return entries.map((e) => {
    const s = byPath.get(e.path);
    return { ...e, sha: s?.sha ?? null, state: s?.state ?? "uninitialized" };
  });
}

export async function legacySyncStatus(ctx: ToolContext): Promise<SyncEntry[]> {
  const subs = await legacyListSubmodules(ctx);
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
      trackedChanges: null,
      untracked: null,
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
