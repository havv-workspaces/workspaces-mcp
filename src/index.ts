#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { runAllowed } from "./exec.js";
import { findRoot } from "./paths.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const root = findRoot();
  const server = createServer({ root, run: runAllowed });
  await server.connect(new StdioServerTransport());
  console.error(`workspaces-mcp ready (root: ${root})`); // stdout is reserved for MCP
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
