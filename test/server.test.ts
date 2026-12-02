import { existsSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { TOOL_NAMES } from "../src/server.js";
import { makeWorkspace } from "./helpers.js";

const entry = path.join(import.meta.dirname, "..", "dist", "index.js");

describe("stdio server (dist/index.js)", () => {
  it("lists exactly the 5 tools and serves list_submodules", async () => {
    expect(existsSync(entry), "run `pnpm build` first").toBe(true);
    const { root } = makeWorkspace();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: { ...(process.env as Record<string, string>), WORKSPACES_ROOT: root },
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
      expect(tools).toHaveLength(5);
      const res = (await client.callTool({ name: "list_submodules", arguments: {} })) as { content: { text: string }[] };
      expect(JSON.parse(res.content[0]!.text)).toHaveLength(2);
      const bad = (await client.callTool({ name: "run_tests", arguments: { project: "../x" } })) as { isError?: boolean };
      expect(bad.isError).toBe(true);
    } finally {
      await client.close();
    }
  }, 30000);
});
