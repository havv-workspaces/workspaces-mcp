import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { initRepo, tmpDir } from "./helpers.js";
import { assertAllowed, runAllowed } from "../src/exec.js";

// Shared with the Rust port (rust/tests/allowlist.rs): one list, two implementations.
const cases = JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures", "allowlist.json"), "utf8")) as {
  allowed: [string, string[]][];
  rejected: [string, string[]][];
  counts: { allowed: number; rejected: number };
};
const ok = cases.allowed;
const bad = cases.rejected;

it("the shared allowlist fixture holds exactly the cases it declares", () => {
  expect(ok).toHaveLength(cases.counts.allowed);
  expect(bad).toHaveLength(cases.counts.rejected);
});

describe("allowlist", () => {
  for (const [c, a] of ok) it(`allows ${c} ${a.join(" ")}`, () => expect(() => assertAllowed(c, a)).not.toThrow());
  for (const [c, a] of bad) it(`rejects ${c} ${a.join(" ")}`, () => expect(() => assertAllowed(c, a)).toThrow(/not allowed/i));

  it("runAllowed refuses git push without spawning", async () => {
    await expect(runAllowed("git", ["push"], { cwd: process.cwd() })).rejects.toThrow(/not allowed/i);
  });

  it("runs an allowed command", async () => {
    const dir = tmpDir();
    initRepo(dir);
    const r = await runAllowed("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("main");
  });
});
