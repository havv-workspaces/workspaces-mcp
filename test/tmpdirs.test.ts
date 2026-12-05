import { chmodSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { cleanupTmpDirs, initRepo, leakedTmpDirs, tmpDir } from "./helpers.js";

it("cleanupTmpDirs removes tracked dirs, including a git repo with read-only objects", async () => {
  const dir = tmpDir();
  initRepo(path.join(dir, "repo"));
  const ro = path.join(dir, "ro.txt");
  writeFileSync(ro, "x");
  chmodSync(ro, 0o444);
  expect(leakedTmpDirs()).toContain(dir);
  await cleanupTmpDirs();
  expect(existsSync(dir)).toBe(false);
  expect(leakedTmpDirs()).toEqual([]);
});

it("does not touch dirs it did not create", async () => {
  const other = path.join(path.dirname(tmpDir()), "wsmcp-not-ours");
  writeFileSync(other, "x");
  await cleanupTmpDirs();
  expect(existsSync(other)).toBe(true);
  (await import("node:fs")).rmSync(other);
});
