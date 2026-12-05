import { afterAll, describe, expect, it } from "vitest";
import { cleanupTmpDirs } from "./helpers.js";
import { MAX_ITEMS, MAX_RESPONSE_BYTES, capList, fitResponse, newLimits } from "../src/limits.js";

afterAll(cleanupTmpDirs);

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v, null, 2), "utf8");

describe("limits", () => {
  it("capList keeps MAX_ITEMS and reports omitted", () => {
    const l = newLimits();
    const kept = capList(Array.from({ length: 120 }, (_, i) => i), "items", l);
    expect(kept).toHaveLength(MAX_ITEMS);
    expect(l.omitted.items).toBe(120 - MAX_ITEMS);
  });

  it("capList leaves short lists untouched and records nothing", () => {
    const l = newLimits();
    const kept = capList([1, 2, 3], "items", l);
    expect(kept).toEqual([1, 2, 3]);
    expect(l.omitted).toEqual({});
  });

  it("fitResponse returns small clean payloads unchanged (no limits field)", () => {
    const payload = { a: 1, b: "x" };
    expect(fitResponse(payload, newLimits())).toBe(payload);
    const arr = [{ p: 1 }];
    expect(fitResponse(arr, newLimits())).toBe(arr);
  });

  it("fitResponse keeps an oversized object under MAX_RESPONSE_BYTES and flags truncation", () => {
    const out = fitResponse({ ok: true, output: "x".repeat(1_000_000), tail: "y".repeat(10) }, newLimits()) as Record<string, unknown>;
    expect(bytes(out)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect((out.limits as { truncated: boolean }).truncated).toBe(true);
    expect(out.ok).toBe(true);
  });

  it("fitResponse wraps a flagged array as { items, limits } and fits it", () => {
    const l = newLimits();
    const rows = Array.from({ length: 30 }, (_, i) => ({ path: `p${i}`, blob: "z".repeat(5000) }));
    const out = fitResponse(rows, l) as { items: unknown[]; limits: { truncated: boolean; omitted: Record<string, number> } };
    expect(bytes(out)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(out.limits.truncated).toBe(true);
    expect(out.items.length).toBeLessThan(30);
    expect(out.limits.omitted.items).toBe(30 - out.items.length);
  });

  it("fitResponse surfaces timedOut entries even when the payload is small", () => {
    const l = newLimits();
    l.timedOut.push("mods/m1");
    const out = fitResponse([{ path: "mods/m1" }], l) as { items: unknown[]; limits: { timedOut: string[] } };
    expect(out.limits.timedOut).toEqual(["mods/m1"]);
    expect(out.items).toHaveLength(1);
  });
});

describe("server guard (in-memory client)", () => {
  it("git_not_found: a failing runner yields ok:false naming git, and the server keeps serving", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { createServer } = await import("../src/server.js");
    const { makeWorkspace } = await import("./helpers.js");
    const { root } = makeWorkspace();
    const server = createServer({
      root,
      run: async () => {
        throw new Error("spawn git ENOENT");
      },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const res = (await client.callTool({ name: "sync_status", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
      expect(res.isError).toBe(true);
      const body = JSON.parse(res.content[0]!.text) as { ok: boolean; error: { message: string } };
      expect(body.ok).toBe(false);
      expect(body.error.message).toMatch(/git/);
      // still alive: a second call answers (does not hang or crash)
      const again = (await client.callTool({ name: "sync_status", arguments: {} })) as { isError?: boolean };
      expect(again.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  }, 30000);
});
