import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { ToolContext } from "../context.js";
import { resolveInRoot } from "../paths.js";
import { listSubmodules } from "./list-submodules.js";

export type RunnerKind = "dotnet" | "go" | "pnpm" | "pytest";

export interface RunTestsInput {
  project: string;
  filter?: string | undefined;
}

export interface RunTestsResult {
  ok: true;
  project: string;
  runner: RunnerKind;
  command: string;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  output: string;
}

const FILTER = /^[\w.:\/\\-]{1,100}$/;
const OUTPUT_TAIL = 20_000;
const TIMEOUT_MS = 10 * 60_000;

function detect(dir: string): RunnerKind | null {
  const names = readdirSync(dir);
  if (names.some((n) => /\.(slnx?|csproj)$/.test(n))) return "dotnet";
  if (names.includes("go.mod")) return "go";
  if (names.includes("package.json")) return "pnpm";
  if (names.some((n) => ["pyproject.toml", "pytest.ini", "setup.cfg", "conftest.py"].includes(n))) return "pytest";
  return null;
}

function build(kind: RunnerKind, filter?: string): { command: string; args: string[] } {
  switch (kind) {
    case "dotnet":
      return { command: "dotnet", args: ["test", "--nologo", ...(filter ? ["--filter", filter] : [])] };
    case "go":
      return { command: "go", args: ["test", "./...", ...(filter ? ["-run", filter] : [])] };
    case "pnpm":
      return { command: "pnpm", args: ["test", ...(filter ? ["--", "-t", filter] : [])] };
    case "pytest":
      return { command: "pytest", args: ["-q", ...(filter ? ["-k", filter] : [])] };
  }
}

/** Run the project's tests. `project` must be a known, initialized submodule path. */
export async function runTests(ctx: ToolContext, input: RunTestsInput): Promise<RunTestsResult> {
  const { project, filter } = input;
  if (filter !== undefined && (filter.startsWith("-") || !FILTER.test(filter))) {
    throw new Error("Invalid filter: use only letters, digits and . : / \\ _ - (max 100 chars, not starting with '-')");
  }
  const abs = resolveInRoot(ctx.root, project);
  const rel = path.relative(ctx.root, abs).split(path.sep).join("/");
  const subs = await listSubmodules(ctx);
  const sub = subs.find((s) => s.path === rel);
  if (!sub) throw new Error(`Unknown project: ${project} (must be a submodule path; see list_submodules)`);
  if (sub.state === "uninitialized" || !existsSync(abs)) throw new Error(`Project is not initialized: ${rel}`);
  const kind = detect(abs);
  if (!kind) throw new Error(`No test runner detected in ${rel} (looked for dotnet/go/pnpm/pytest markers)`);
  const { command, args } = build(kind, filter);
  const r = await ctx.run(command, args, { cwd: abs, timeoutMs: TIMEOUT_MS, maxOutputBytes: 2_000_000, tail: true });
  const combined = `${r.stdout}${r.stderr ? `\n[stderr]\n${r.stderr}` : ""}`;
  return {
    ok: true,
    project: rel,
    runner: kind,
    command: [command, ...args].join(" "),
    passed: r.code === 0 && !r.timedOut,
    exitCode: r.code,
    timedOut: r.timedOut,
    truncated: r.truncated || combined.length > OUTPUT_TAIL,
    output: combined.length > OUTPUT_TAIL ? combined.slice(-OUTPUT_TAIL) : combined,
  };
}
