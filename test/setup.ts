import { existsSync } from "node:fs";
import { afterAll } from "vitest";
import { cleanupTmpDirs, leakedTmpDirs } from "./helpers.js";

// Runs for every test file: remove the temp repos it created, then fail if any survived.
afterAll(async () => {
  const dirs = leakedTmpDirs();
  await cleanupTmpDirs();
  const left = dirs.filter((d) => existsSync(d));
  if (left.length > 0) throw new Error(`Leaked ${left.length} temp dir(s) (wsmcp-*): ${left.join(", ")}`);
});
