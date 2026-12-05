import { spawn } from "node:child_process";

export class NotAllowedError extends Error {
  constructor(reason: string) {
    super(`Command not allowed: ${reason}`);
    this.name = "NotAllowedError";
  }
}

type Matcher = string | RegExp;

/** Allowed argv shape for a git subcommand (everything after the subcommand name). */
interface Rule {
  /** Flags (no value) accepted anywhere. */
  flags?: Matcher[];
  /** `--name=value` flags, with a validator for the value. */
  valueFlags?: Record<string, RegExp>;
  /** Positional args (not starting with '-') must match this. */
  positionals?: RegExp;
  /** Max number of positionals. */
  maxPositionals?: number;
  /** Allow `--` followed by path args. */
  paths?: boolean;
  /** Require exactly one of these argv lists (overrides everything else). */
  exact?: string[][];
}

const REF = /^[\w.\/@{}^~:-]+$/;
const SAFE_PATH = /^[^\0\n\r]+$/;

const GIT: Record<string, Rule> = {
  status: { flags: ["--porcelain", "--porcelain=v1", "--porcelain=v2", "--short", "-s", "-b", "--branch", "-uno", "--untracked-files=no", "--no-renames"] },
  "rev-parse": { flags: ["--abbrev-ref", "--show-toplevel", "--git-dir", "--short", "--verify", "--is-inside-work-tree"], positionals: REF, maxPositionals: 2 },
  "rev-list": { flags: ["--left-right", "--count"], positionals: REF, maxPositionals: 2 },
  diff: {
    flags: ["--stat", "--name-only", "--name-status", "--numstat", "--raw", "--cached", "--staged", "--no-color", "--submodule=short", "--submodule=log", "--no-ext-diff", "--no-textconv"],
    positionals: REF,
    maxPositionals: 2,
    paths: true,
  },
  log: { flags: ["--oneline", "-1", /^-n\d+$/], valueFlags: { "--format": /^[%\w ]+$/ }, positionals: REF, maxPositionals: 1 },
  "ls-files": { flags: ["--stage", "-s", "-z"], paths: true },
  "ls-tree": { positionals: REF, maxPositionals: 1, paths: true },
  submodule: { exact: [["status"], ["status", "--recursive"]] },
};

const PNPM_FILTER = /^[\w.:\/\\-]+$/;
const DOTNET_FILTER = /^[A-Za-z0-9_.=~!&|() <>-]+$/;
const GO_RUN = /^[\w.^$|()*+?-]+$/;
const PYTEST_K = /^[\w .()-]+$/;

const isValue = (v: string | undefined, re: RegExp): boolean => v !== undefined && !v.startsWith("-") && re.test(v);

function checkRule(name: string, args: string[], rule: Rule): void {
  if (rule.exact) {
    if (!rule.exact.some((e) => e.length === args.length && e.every((x, i) => x === args[i]))) {
      throw new NotAllowedError(`${name} ${args.join(" ")}`);
    }
    return;
  }
  let positionals = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") {
      if (!rule.paths) throw new NotAllowedError(`${name}: '--' paths`);
      for (const p of args.slice(i + 1)) if (!SAFE_PATH.test(p)) throw new NotAllowedError(`${name}: bad path`);
      return;
    }
    if (a.startsWith("-")) {
      const eq = a.indexOf("=");
      const vf = eq > 0 ? rule.valueFlags?.[a.slice(0, eq)] : undefined;
      if (vf) {
        if (!vf.test(a.slice(eq + 1))) throw new NotAllowedError(`${name}: bad value for ${a}`);
        continue;
      }
      if (!(rule.flags ?? []).some((m) => (typeof m === "string" ? m === a : m.test(a)))) {
        throw new NotAllowedError(`${name}: flag ${a}`);
      }
      continue;
    }
    if (!rule.positionals || !rule.positionals.test(a) || ++positionals > (rule.maxPositionals ?? 0)) {
      throw new NotAllowedError(`${name}: argument ${a}`);
    }
  }
}

/** Throws NotAllowedError unless the (command, args) pair matches the allowlist. */
export function assertAllowed(command: string, args: readonly string[]): void {
  const a = [...args];
  for (const x of a) if (typeof x !== "string" || x.includes("\0")) throw new NotAllowedError("invalid argument");
  switch (command) {
    case "git": {
      const sub = a[0];
      if (!sub || sub.startsWith("-")) throw new NotAllowedError("git global options");
      if (sub === "add") {
        // Only `git add -- <path>`.
        if (a.length === 3 && a[1] === "--" && isValue(a[2], SAFE_PATH)) return;
        throw new NotAllowedError("git add (only `git add -- <path>`)");
      }
      const rule = Object.hasOwn(GIT, sub) ? GIT[sub] : undefined;
      if (!rule) throw new NotAllowedError(`git ${sub}`);
      checkRule(`git ${sub}`, a.slice(1), rule);
      return;
    }
    case "pnpm": {
      if (a[0] !== "test" && !(a[0] === "run" && a[1] === "test")) throw new NotAllowedError(`pnpm ${a.join(" ")}`);
      const rest = a.slice(a[0] === "run" ? 2 : 1);
      if (rest.length === 0) return;
      if (rest.length === 3 && rest[0] === "--" && rest[1] === "-t" && isValue(rest[2], PNPM_FILTER)) return;
      throw new NotAllowedError(`pnpm ${a.join(" ")}`);
    }
    case "dotnet": {
      if (a[0] !== "test") throw new NotAllowedError(`dotnet ${a[0] ?? ""}`);
      const rest = a.slice(1);
      for (let i = 0; i < rest.length; i++) {
        const x = rest[i] as string;
        if (x === "--nologo") continue;
        if (x === "--filter" && isValue(rest[i + 1], DOTNET_FILTER)) {
          i++;
          continue;
        }
        throw new NotAllowedError(`dotnet test ${x}`);
      }
      return;
    }
    case "go": {
      if (a[0] !== "test" || a[1] !== "./...") throw new NotAllowedError(`go ${a.join(" ")}`);
      const rest = a.slice(2);
      if (rest.length === 0) return;
      if (rest.length === 2 && rest[0] === "-run" && isValue(rest[1], GO_RUN)) return;
      throw new NotAllowedError(`go ${a.join(" ")}`);
    }
    case "pytest": {
      for (let i = 0; i < a.length; i++) {
        const x = a[i] as string;
        if (x === "-q") continue;
        if (x === "-k" && isValue(a[i + 1], PYTEST_K)) {
          i++;
          continue;
        }
        throw new NotAllowedError(`pytest ${x}`);
      }
      return;
    }
    case "devctl": {
      if (a.length === 1 && a[0] === "status") return;
      throw new NotAllowedError(`devctl ${a.join(" ")}`);
    }
    default:
      throw new NotAllowedError(command);
  }
}

export interface RunOptions {
  cwd: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export type Runner = (command: string, args: string[], opts: RunOptions) => Promise<RunResult>;

/** Validate against the allowlist, then spawn with shell:false. */
export const runAllowed: Runner = async (command, args, opts) => {
  assertAllowed(command, args);
  let file = command;
  let argv = args;
  // Windows: pnpm is a .cmd shim which cannot be spawned directly. Its arguments were
  // validated above against a strict charset (no spaces or cmd metacharacters).
  if (process.platform === "win32" && command === "pnpm") {
    file = process.env.ComSpec ?? "cmd.exe";
    argv = ["/d", "/c", "pnpm.cmd", ...args];
  }
  const max = opts.maxOutputBytes ?? 1_000_000;
  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn(file, argv, {
      cwd: opts.cwd,
      shell: false,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    });
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    const take = (cur: string, chunk: Buffer): string => {
      if (cur.length >= max) {
        truncated = true;
        return cur;
      }
      const next = cur + chunk.toString("utf8");
      if (next.length > max) truncated = true;
      return next.slice(0, max);
    };
    child.stdout.on("data", (c: Buffer) => (stdout = take(stdout, c)));
    child.stderr.on("data", (c: Buffer) => (stderr = take(stderr, c)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs ?? 60_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, truncated });
    });
  });
};
