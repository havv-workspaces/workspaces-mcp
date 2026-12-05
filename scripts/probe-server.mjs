// Calls any stdio MCP server binary through the TypeScript SDK client: tools/list, N x PROBE_TOOL, and RSS of the server.
// Usage: node scripts/probe-server.mjs <command> [args...]   (env PROBE_CALLS, default 200)
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error("usage: node scripts/probe-server.mjs <command> [args...]");
const calls = Number(process.env.PROBE_CALLS ?? 200);
const tool = process.env.PROBE_TOOL ?? "list_submodules"; // the tool to call repeatedly

const rssMB = (pid) => {
  if (process.platform === "win32") {
    const out = execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: "utf8" });
    return Math.round(Number(out.trim()) / 1048576 * 10) / 10;
  }
  const kb = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
  return Math.round(Number(kb.trim()) / 1024 * 10) / 10;
};

const transport = new StdioClientTransport({ command, args, env: { ...process.env }, stderr: "pipe" });
const client = new Client({ name: "probe", version: "0.0.0" });
const t0 = Date.now();
await client.connect(transport);
const startMs = Date.now() - t0;
const { tools } = await client.listTools();
console.log("tools:", tools.map((t) => t.name).join(", "), `| connect ${startMs} ms`);
const pid = transport.pid;
console.log("rss after connect (MB):", rssMB(pid));
const lat = [];
for (let i = 0; i < calls; i++) {
  const s = process.hrtime.bigint();
  const r = await client.callTool({ name: tool, arguments: {} });
  if (r.isError) throw new Error(`${tool} returned an error: ${JSON.stringify(r.content).slice(0, 300)}`);
  lat.push(Number(process.hrtime.bigint() - s) / 1e6);
}
lat.sort((a, b) => a - b);
console.log(`calls: ${calls}  p50 ${lat[Math.floor(calls / 2)].toFixed(2)} ms  p95 ${lat[Math.floor(calls * 0.95)].toFixed(2)} ms`);
console.log("rss after calls (MB):", rssMB(pid));
await client.close();
