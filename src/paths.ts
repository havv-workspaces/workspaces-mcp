import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export interface FindRootOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
}

/** Workspace root: $WORKSPACES_ROOT, else nearest ancestor of cwd containing .gitmodules. */
export function findRoot(opts: FindRootOptions = {}): string {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const fromEnv = env.WORKSPACES_ROOT;
  if (fromEnv) {
    if (!existsSync(fromEnv) || !statSync(fromEnv).isDirectory()) {
      throw new Error(`WORKSPACES_ROOT is not a directory: ${fromEnv}`);
    }
    return realpathSync(fromEnv);
  }
  let dir = path.resolve(cwd);
  for (;;) {
    if (existsSync(path.join(dir, ".gitmodules"))) return realpathSync(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Workspace root not found: set WORKSPACES_ROOT or run inside a repo with .gitmodules");
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve `input` (relative to root, or absolute) and ensure the real location
 * (symlinks/junctions resolved) stays inside root. Returns the lexical absolute path.
 */
export function resolveInRoot(root: string, input: string): string {
  if (typeof input !== "string" || input.length === 0) throw new Error("Path must be a non-empty string");
  if (input.includes("\0")) throw new Error("Path contains NUL byte");
  const realRoot = realpathSync(root);
  const abs = path.resolve(root, input);
  if (!isInside(path.resolve(root), abs) && !isInside(realRoot, abs)) {
    throw new Error(`Path is outside the workspace root: ${input}`);
  }
  // realpath of the deepest existing ancestor (target may not exist yet).
  // Climb only while NOTHING exists there, not even a link: existsSync follows links, so a dangling link would be
  // skipped and its parent (inside the root) would vouch for it.
  let probe = abs;
  while (!existsLexically(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  let real: string;
  try {
    real = realpathSync(probe);
  } catch {
    // A link that does not resolve cannot be proven to stay inside the root.
    throw new Error(`Path is outside the workspace root (unresolvable link): ${input}`);
  }
  if (!isInside(realRoot, real)) {
    throw new Error(`Path is outside the workspace root (symlink): ${input}`);
  }
  return abs;
}

/** True when something exists at `p`, including a link that points nowhere (lstat does not follow links). */
function existsLexically(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}
