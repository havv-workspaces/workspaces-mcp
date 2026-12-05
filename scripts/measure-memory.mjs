// Usage: node scripts/measure-memory.mjs [--tool list_submodules,sync_status] [--points 0,50,100,200,500,1000] [--batch 10] [--root D:/Workspaces]
// Starts dist/index.js over stdio (with --expose-gc + scripts/mem-probe.cjs), sends tools/call in batches,
// and samples RSS/heapUsed (after forced GC + settle) at each checkpoint. Read-only tools only.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const tools = arg("tool", "list_submodules,sync_status").split(",");
const points = arg("points", "0,50,100,200,500,1000").split(",").map(Number);
const batch = Number(arg("batch", "10"));
const root = arg("root", process.env.WORKSPACES_ROOT ?? "D:/Workspaces");
const settleMs = Number(arg("settle", "1500"));

const tmp = mkdtempSync(path.join(tmpdir(), "wsmcp-mem-"));
const probe = path.join(tmp, "mem.json");
const child = spawn(process.execPath, ["--expose-gc", "--require", path.join(here, "mem-probe.cjs"), path.join(here, "..", "dist", "index.js")], {
  env: { ...process.env, WORKSPACES_ROOT: root, MEM_PROBE_FILE: probe },
  stdio: ["pipe", "pipe", "ignore"],
});

const pending = new Map();
let buf = "";
child.stdout.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    pending.get(m.id)?.(m); pending.delete(m.id);
  }
});
let id = 0;
const rpc = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sample() {
  await sleep(settleMs);
  const since = Date.now();
  for (;;) {
    await sleep(150);
    try { const s = JSON.parse(readFileSync(probe, "utf8")); if (s.t > since) return s; } catch {}
  }
}
const mb = (n) => (n / 1048576).toFixed(1);

try {
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mem-measure", version: "0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  let done = 0, errors = 0;
  const rows = [];
  for (const p of points) {
    while (done < p) {
      const n = Math.min(batch, p - done);
      const rs = await Promise.all(Array.from({ length: n }, (_, k) => rpc("tools/call", { name: tools[(done + k) % tools.length], arguments: {} })));
      errors += rs.filter((r) => r.error || r.result?.isError).length;
      done += n;
    }
    const s = await sample();
    rows.push({ calls: p, rss: s.rss, heap: s.heapUsed, ext: s.external, ab: s.arrayBuffers });
  }
  console.log(`tools=${tools} batch=${batch} root=${root} errors=${errors}`);
  console.log("calls | rssMB | heapUsedMB | externalMB | arrayBuffersMB");
  for (const r of rows) console.log(`${String(r.calls).padStart(5)} | ${mb(r.rss).padStart(6)} | ${mb(r.heap).padStart(6)} | ${mb(r.ext).padStart(6)} | ${mb(r.ab).padStart(6)}`);
  const a = rows.find((r) => r.calls >= 100) ?? rows[0], z = rows[rows.length - 1];
  console.log(`slope after ${a.calls} calls: rss ${((z.rss - a.rss) / (z.calls - a.calls) / 1024).toFixed(2)} KB/call, heap ${((z.heap - a.heap) / (z.calls - a.calls) / 1024).toFixed(2)} KB/call`);
} finally {
  child.kill();
  await sleep(300);
  rmSync(tmp, { recursive: true, force: true });
}
