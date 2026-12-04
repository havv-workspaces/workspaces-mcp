import type { ToolContext } from "../context.js";
import { GIT_CONCURRENCY, mapLimit } from "../pool.js";
import { deriveState, readRecorded, type SubmoduleState } from "./list-submodules.js";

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

export interface BranchStatus {
  /** Branch name; "HEAD" when detached; null when unborn. */
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  dirty: boolean;
}

/** Parse the output of `git status --porcelain=v2 --branch`. */
export function parsePorcelainV2(text: string): BranchStatus {
  const st: BranchStatus = { branch: null, head: null, upstream: null, ahead: null, behind: null, dirty: false };
  for (const line of text.split(/\r?\n/)) {
    if (line === "") continue;
    if (!line.startsWith("# ")) {
      st.dirty = true; // 1/2/u (changed), ? (untracked), ! (ignored, not requested)
      continue;
    }
    const sp = line.indexOf(" ", 2);
    const key = sp < 0 ? line.slice(2) : line.slice(2, sp);
    const val = sp < 0 ? "" : line.slice(sp + 1);
    if (key === "branch.oid") st.head = val === "(initial)" ? null : val;
    else if (key === "branch.head") st.branch = val === "(detached)" ? "HEAD" : val;
    else if (key === "branch.upstream") st.upstream = val;
    else if (key === "branch.ab") {
      const m = /^\+(\d+) -(\d+)$/.exec(val);
      if (m) {
        st.ahead = Number(m[1]);
        st.behind = Number(m[2]);
      }
    }
  }
  if (st.head === null) st.branch = null; // unborn branch: same as the old rev-parse failure
  return st;
}

async function statusOf(ctx: ToolContext, abs: string): Promise<BranchStatus | null> {
  const res = await ctx.run("git", ["status", "--porcelain=v2", "--branch"], { cwd: abs, timeoutMs: 30_000 });
  return res.code === 0 ? parsePorcelainV2(res.stdout) : null;
}

/** One `git status --porcelain=v2 --branch` per submodule, run in parallel (bounded). Never fetches. */
export async function syncStatus(ctx: ToolContext): Promise<SyncEntry[]> {
  const recs = await readRecorded(ctx);
  return mapLimit(recs, GIT_CONCURRENCY, async (r): Promise<SyncEntry> => {
    const st = r.populated && r.abs !== null && r.recorded !== null ? await statusOf(ctx, r.abs) : null;
    const { state } = deriveState(r, st?.head ?? null);
    const entry: SyncEntry = {
      path: r.path,
      state,
      branch: null,
      head: null,
      dirty: null,
      ahead: null,
      behind: null,
      pointerDrift: state === "modified",
    };
    if (state !== "uninitialized" && st) {
      entry.branch = st.branch;
      entry.head = st.head;
      entry.dirty = st.dirty;
      entry.ahead = st.ahead;
      entry.behind = st.behind;
    }
    return entry;
  });
}
