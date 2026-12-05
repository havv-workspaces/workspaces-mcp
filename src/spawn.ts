import { spawn, type ChildProcess } from "node:child_process";

export interface RunOptions {
  cwd: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Keep the LAST maxOutputBytes of each stream instead of the first (test runners print the verdict at the end). */
  tail?: boolean;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

/** After a timeout kill, how long to wait for the streams to close before giving up on them. */
const SETTLE_MS = 3000;

/** Kill the child and everything it started. Windows: `taskkill /T /F`; POSIX: the child leads its own process group. */
export function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") {
      // Fixed argv, never built from tool input.
      const k = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
      k.on("error", () => child.kill("SIGKILL"));
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * Spawn without a shell, cap the captured output and enforce a timeout that kills the whole process tree.
 * NO allowlist here: callers must validate the command first (see exec.ts `runAllowed`).
 */
export function spawnBounded(file: string, argv: string[], opts: RunOptions, env?: NodeJS.ProcessEnv): Promise<RunResult> {
  const max = opts.maxOutputBytes ?? 1_000_000;
  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn(file, argv, {
      cwd: opts.cwd,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32", // own process group so killTree can signal -pid
      env: env ?? process.env,
    });
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let done = false;
    const take = (cur: string, chunk: Buffer): string => {
      const next = cur + chunk.toString("utf8");
      if (next.length <= max) return next;
      truncated = true;
      return opts.tail ? next.slice(-max) : next.slice(0, max);
    };
    child.stdout.on("data", (c: Buffer) => (stdout = take(stdout, c)));
    child.stderr.on("data", (c: Buffer) => (stderr = take(stderr, c)));
    let settle: NodeJS.Timeout | undefined;
    const finish = (code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (settle) clearTimeout(settle);
      resolve({ code, stdout, stderr, timedOut, truncated });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // A survivor holding our pipes would keep "close" from firing: stop waiting for it.
      settle = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null);
      }, SETTLE_MS);
    }, opts.timeoutMs ?? 60_000);
    child.on("error", (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (settle) clearTimeout(settle);
      reject(e);
    });
    child.on("close", (code) => finish(code));
  });
}
