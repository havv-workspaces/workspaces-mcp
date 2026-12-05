import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { spawnBounded } from "../src/spawn.js";
import { cleanupTmpDirs, tmpDir } from "./helpers.js";

afterAll(cleanupTmpDirs);
const node = process.execPath;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("spawnBounded", () => {
  it("returns exit code and output", async () => {
    const dir = tmpDir();
    const r = await spawnBounded(node, ["-e", "console.log('hi'); console.error('err'); process.exit(3)"], { cwd: dir });
    expect(r).toMatchObject({ code: 3, timedOut: false, truncated: false });
    expect(r.stdout.trim()).toBe("hi");
    expect(r.stderr.trim()).toBe("err");
  });

  it("head mode keeps the first bytes, tail mode keeps the last", async () => {
    const dir = tmpDir();
    const script = "process.stdout.write('A'.repeat(1000) + 'MID' + 'B'.repeat(1000))";
    const head = await spawnBounded(node, ["-e", script], { cwd: dir, maxOutputBytes: 100 });
    expect(head.truncated).toBe(true);
    expect(head.stdout).toBe("A".repeat(100));
    const tail = await spawnBounded(node, ["-e", script], { cwd: dir, maxOutputBytes: 100, tail: true });
    expect(tail.truncated).toBe(true);
    expect(tail.stdout).toBe("B".repeat(100));
  });

  it("timeout_kills_tree: a grandchild that keeps writing stops when the direct child times out", async () => {
    const dir = tmpDir();
    const hb = path.join(dir, "heartbeat.txt");
    const grand = path.join(dir, "grand.js");
    writeFileSync(grand, `const fs=require("fs");setInterval(()=>fs.appendFileSync(${JSON.stringify(hb)},"x"),50);`);
    // The direct child must be a launcher that does NOT put its children in a Node job object (libuv kills
    // those by itself), exactly like `cmd /c pnpm.cmd ...` in runAllowed: cmd.exe on Windows, sh elsewhere.
    let file: string;
    let argv: string[];
    if (process.platform === "win32") {
      writeFileSync(path.join(dir, "chain.cmd"), `@echo off\r\n"${node}" "${grand}"\r\n`);
      file = "cmd.exe";
      argv = ["/d", "/c", path.join(dir, "chain.cmd")];
    } else {
      writeFileSync(path.join(dir, "chain.sh"), `#!/bin/sh\n"${node}" "${grand}"\nexit 0\n`);
      file = "/bin/sh";
      argv = [path.join(dir, "chain.sh")];
    }
    const t0 = Date.now();
    const r = await spawnBounded(file, argv, { cwd: dir, timeoutMs: 1500 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(8000);
    await sleep(300); // let any straggler die
    const size1 = statSync(hb).size;
    expect(size1).toBeGreaterThan(0); // the grandchild really ran
    await sleep(1000);
    expect(statSync(hb).size, "grandchild kept writing after the timeout").toBe(size1);
    expect(readFileSync(hb, "utf8").length).toBe(size1);
  }, 30000);

  it("a missing executable rejects instead of hanging", async () => {
    const dir = tmpDir();
    await expect(spawnBounded("definitely-not-a-real-binary-xyz", [], { cwd: dir })).rejects.toThrow();
  });
});
