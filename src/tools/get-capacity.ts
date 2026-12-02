import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

// Schema v1 copied from llm-bench (commit 307dccb); keep in sync when the schema changes.
const SCHEMA_PATH = new URL("../../schema/capacity.schema.json", import.meta.url);

export const SUPPORTED_MAJOR = 1;

export type CapacityErrorCode = "NOT_FOUND" | "UNREADABLE" | "INVALID_JSON" | "UNSUPPORTED_VERSION" | "SCHEMA_INVALID";

export interface CapacityError {
  code: CapacityErrorCode;
  message: string;
  details?: string[];
}

export interface Recommendations {
  parallelAgents: { safe: number; max: number; availableRamBytes: number; agentRssBytes: number; basis: string };
  models: { model: string; quant: string; reason: string }[];
  notes: string[];
}

export type CapacityResult =
  | {
      ok: true;
      file: string;
      schemaVersion: string;
      generatedAt: string;
      machine: unknown;
      runtime: unknown;
      results: unknown[];
      recommendations: Recommendations;
    }
  | { ok: false; error: CapacityError };

export function defaultCapacityFile(env: Record<string, string | undefined> = process.env): string {
  return env.LLM_BENCH_CAPACITY ?? path.join(os.homedir(), ".llm-bench", "capacity.json");
}

let compiled: ReturnType<Ajv2020["compile"]> | undefined;

/** Validator plug point: checks the document against capacity.schema.json (v1). */
export function validateCapacity(data: unknown): CapacityError | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { code: "SCHEMA_INVALID", message: "capacity.json must be a JSON object" };
  }
  const v = (data as { schemaVersion?: unknown }).schemaVersion;
  if (typeof v !== "string" || !/^\d+\.\d+\.\d+$/.test(v)) {
    return { code: "SCHEMA_INVALID", message: "schemaVersion must be a semver string" };
  }
  const major = Number(v.split(".")[0]);
  if (major !== SUPPORTED_MAJOR) {
    return { code: "UNSUPPORTED_VERSION", message: `Unsupported schemaVersion ${v}; this reader supports major ${SUPPORTED_MAJOR}` };
  }
  if (!compiled) {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats.default(ajv);
    compiled = ajv.compile(JSON.parse(readFileSync(SCHEMA_PATH, "utf8")));
  }
  if (compiled(data)) return null;
  const details = (compiled.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`);
  return { code: "SCHEMA_INVALID", message: "capacity.json does not match schema v1", details };
}

export async function getCapacity(opts: { file?: string } = {}): Promise<CapacityResult> {
  const file = opts.file ?? defaultCapacityFile();
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return {
      ok: false,
      error: code === "ENOENT" ? { code: "NOT_FOUND", message: `capacity.json not found: ${file}` } : { code: "UNREADABLE", message: `Cannot read ${file}: ${(e as Error).message}` },
    };
  }
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^﻿/, ""));
  } catch (e) {
    return { ok: false, error: { code: "INVALID_JSON", message: `Invalid JSON in ${file}: ${(e as Error).message}` } };
  }
  const err = validateCapacity(data);
  if (err) return { ok: false, error: err };
  const d = data as Record<string, unknown> & { schemaVersion: string; generatedAt: string; results: unknown[]; recommendations: Recommendations };
  const pa = d.recommendations.parallelAgents;
  const rec: Recommendations = {
    parallelAgents: { safe: pa.safe, max: pa.max, availableRamBytes: pa.availableRamBytes, agentRssBytes: pa.agentRssBytes, basis: pa.basis },
    models: d.recommendations.models.map((m) => ({ model: m.model, quant: m.quant, reason: m.reason })),
    notes: d.recommendations.notes,
  };
  return { ok: true, file, schemaVersion: d.schemaVersion, generatedAt: d.generatedAt, machine: d.machine, runtime: d.runtime, results: d.results, recommendations: rec };
}
