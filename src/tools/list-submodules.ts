import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ToolContext } from "../context.js";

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

const STATE: Record<string, SubmoduleState> = { " ": "ok", "-": "uninitialized", "+": "modified", U: "conflict" };

export async function listSubmodules(ctx: ToolContext): Promise<Submodule[]> {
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
