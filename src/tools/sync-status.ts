import type { ToolContext } from "../context.js";
import { capList } from "../limits.js";
import { GIT_CONCURRENCY, mapLimitDeadline } from "../pool.js";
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
  /** Tracked files whose content differs (staged or not); -1 means "more than could be counted". null when unknown. */
  trackedChanges: number | null;
  /** The submodule has untracked, not-ignored files. null when unknown. */
  untracked: boolean | null;
  /** A git command for this entry hit its timeout; its fields are partial. */
  timedOut?: true;
  /** The tool deadline passed before this entry was started. */
  skipped?: "deadline";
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

/** Count change lines of `git status --porcelain=v2`: tracked entries (candidates) and whether any untracked file exists. */
export function parseChanges(text: string): { tracked: number; untracked: boolean } {
  let tracked = 0;
  let untracked = false;
  for (const line of text.split(/\r?\n/)) {
    if (line === "" || line.startsWith("# ")) continue;
    if (line.startsWith("? ")) untracked = true;
    else if (!line.startsWith("! ")) tracked++;
  }
  return { tracked, untracked };
}

const OUT_CAP = 256 * 1024;
export const DEFAULT_DEADLINE_MS = 45_000;
export const DEFAULT_CALL_MS = 30_000;

export interface SyncOptions {
  /** Whole-tool budget; entries not started in time are reported as skipped. */
  deadlineMs?: number;
  /** Timeout of one git call (also shortened to the time left). */
  perCallMs?: number;
}

interface Probe {
  status: BranchStatus | null;
  trackedChanges: number | null;
  untracked: boolean | null;
  timedOut: boolean;
}

/** Distinct file names in the output of `git diff --name-only` runs; -1 when any output was cut at the cap. */
function countNames(...outs: { stdout: string; truncated: boolean }[]): number {
  if (outs.some((o) => o.truncated)) return -1;
  const names = new Set<string>();
  for (const o of outs) for (const l of o.stdout.split(/\r?\n/)) if (l !== "") names.add(l);
  return names.size;
}

/**
 * One `git status` for branch, ahead/behind and change candidates. Only when it lists tracked changes are two
 * `git diff --name-only` runs added: `status` also reports files that differ only by line endings (autocrlf),
 * `diff` does not, and that is the definition of "dirty" devctl uses. Nothing here writes to the repository.
 */
async function probe(ctx: ToolContext, abs: string, callMs: number): Promise<Probe> {
  const res = await ctx.run("git", ["status", "--porcelain=v2", "--branch"], { cwd: abs, timeoutMs: callMs, maxOutputBytes: OUT_CAP });
  if (res.timedOut) return { status: null, trackedChanges: null, untracked: null, timedOut: true };
  if (res.code !== 0) return { status: null, trackedChanges: null, untracked: null, timedOut: false };
  const status = parsePorcelainV2(res.stdout);
  const cand = parseChanges(res.stdout);
  if (res.truncated && cand.tracked === 0) {
    // the cap was hit before any tracked entry: treat as unknown-but-many rather than clean
    return { status, trackedChanges: -1, untracked: cand.untracked, timedOut: false };
  }
  if (cand.tracked === 0) return { status, trackedChanges: 0, untracked: cand.untracked, timedOut: false };
  const unstaged = await ctx.run("git", ["diff", "--name-only"], { cwd: abs, timeoutMs: callMs, maxOutputBytes: OUT_CAP });
  const staged = await ctx.run("git", ["diff", "--cached", "--name-only"], { cwd: abs, timeoutMs: callMs, maxOutputBytes: OUT_CAP });
  if (unstaged.timedOut || staged.timedOut) return { status, trackedChanges: null, untracked: cand.untracked, timedOut: true };
  if (unstaged.code !== 0 || staged.code !== 0) return { status, trackedChanges: null, untracked: cand.untracked, timedOut: false };
  return { status, trackedChanges: countNames(unstaged, staged), untracked: cand.untracked, timedOut: false };
}

/** Content-based dirty check of one work tree (same semantics as sync_status): `null` when git could not tell. */
export async function dirtyState(ctx: ToolContext, abs: string, callMs = DEFAULT_CALL_MS): Promise<{ dirty: boolean | null; trackedChanges: number | null; untracked: boolean | null; timedOut: boolean }> {
  const p = await probe(ctx, abs, callMs);
  if (!p.status) return { dirty: null, trackedChanges: null, untracked: null, timedOut: p.timedOut };
  const dirty = p.trackedChanges === null && p.untracked === null ? p.status.dirty : p.trackedChanges !== 0 || p.untracked === true;
  return { dirty, trackedChanges: p.trackedChanges, untracked: p.untracked, timedOut: p.timedOut };
}

/** One bounded `git status` per submodule, in parallel; slow or stuck repos are flagged, never fatal. Never fetches or writes. */
export async function syncStatus(ctx: ToolContext, opts: SyncOptions = {}): Promise<SyncEntry[]> {
  const recs = await readRecorded(ctx);
  const perCall = opts.perCallMs ?? DEFAULT_CALL_MS;
  const base = (r: (typeof recs)[number], state: SubmoduleState): SyncEntry => ({
    path: r.path,
    state,
    branch: null,
    head: null,
    dirty: null,
    ahead: null,
    behind: null,
    pointerDrift: state === "modified",
    trackedChanges: null,
    untracked: null,
  });
  const entries = await mapLimitDeadline(
    recs,
    GIT_CONCURRENCY,
    opts.deadlineMs ?? DEFAULT_DEADLINE_MS,
    async (r, left): Promise<SyncEntry> => {
      const p: Probe =
        r.populated && r.abs !== null && r.recorded !== null
          ? await probe(ctx, r.abs, Math.max(1, Math.min(perCall, left)))
          : { status: null, trackedChanges: null, untracked: null, timedOut: false };
      const { state } = deriveState(r, p.status?.head ?? null);
      const entry = base(r, state);
      if (p.timedOut) {
        entry.timedOut = true;
        ctx.limits?.timedOut.push(r.path);
      }
      if (state !== "uninitialized" && p.status) {
        entry.branch = p.status.branch;
        entry.head = p.status.head;
        entry.ahead = p.status.ahead;
        entry.behind = p.status.behind;
        entry.trackedChanges = p.trackedChanges;
        entry.untracked = p.untracked;
        entry.dirty = p.trackedChanges === null && p.untracked === null ? p.status.dirty : p.trackedChanges !== 0 || p.untracked === true;
      }
      return entry;
    },
    (r) => ({ ...base(r, "uninitialized"), skipped: "deadline" as const }),
  );
  return ctx.limits ? capList(entries, "entries", ctx.limits) : entries;
}
