import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getCapacity } from "../src/tools/get-capacity.js";
import { tmpDir } from "./helpers.js";

const fx = path.join(import.meta.dirname, "fixtures", "capacity");
const invalidDir = path.join(fx, "invalid");

describe("get_capacity", () => {
  it("returns data and recommendations for valid examples", async () => {
    for (const f of ["valid-full.json", "valid-no-gpu.json"]) {
      const r = await getCapacity({ file: path.join(fx, f) });
      expect(r.ok, f).toBe(true);
      if (!r.ok) continue;
      expect(r.recommendations.parallelAgents.safe).toBeTypeOf("number");
      expect(r.recommendations.parallelAgents.max).toBeGreaterThanOrEqual(r.recommendations.parallelAgents.safe);
      expect(Array.isArray(r.recommendations.models)).toBe(true);
      expect(r.schemaVersion).toMatch(/^1\./);
    }
  });

  for (const f of readdirSync(invalidDir).filter((x) => x.endsWith(".json"))) {
    it(`rejects invalid/${f} with a structured error`, async () => {
      const r = await getCapacity({ file: path.join(invalidDir, f) });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.error.code).toBe(f === "major-2.json" ? "UNSUPPORTED_VERSION" : "SCHEMA_INVALID");
      expect(r.error.message).toBeTruthy();
    });
  }

  it("accepts other 1.x versions and ignores unknown fields", async () => {
    const dir = tmpDir();
    const data = JSON.parse((await import("node:fs")).readFileSync(path.join(fx, "valid-full.json"), "utf8"));
    data.schemaVersion = "1.7.2";
    data.futureField = { a: 1 };
    data.recommendations.extra = true;
    const file = path.join(dir, "c.json");
    writeFileSync(file, JSON.stringify(data));
    const r = await getCapacity({ file });
    expect(r.ok).toBe(true);
    if (r.ok) expect(JSON.stringify(r)).not.toContain("futureField");
  });

  it("returns NOT_FOUND when the file is missing", async () => {
    const r = await getCapacity({ file: path.join(tmpDir(), "none.json") });
    expect(r).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("returns INVALID_JSON for corrupt files", async () => {
    const file = path.join(tmpDir(), "c.json");
    writeFileSync(file, "{ nope");
    expect(await getCapacity({ file })).toMatchObject({ ok: false, error: { code: "INVALID_JSON" } });
  });

  it("returns SCHEMA_INVALID when schemaVersion is missing or not a string", async () => {
    const file = path.join(tmpDir(), "c.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1 }));
    expect(await getCapacity({ file })).toMatchObject({ ok: false, error: { code: "SCHEMA_INVALID" } });
  });
});
