// Preloaded into the server (node --expose-gc --require). Every 100 ms: force GC, then write
// {t, rss, heapUsed, external, arrayBuffers} to $MEM_PROBE_FILE. Not shipped; measurement only.
const fs = require("node:fs");
const file = process.env.MEM_PROBE_FILE;
if (file && typeof global.gc === "function") {
  const t = setInterval(() => {
    global.gc();
    const m = process.memoryUsage();
    try {
      fs.writeFileSync(file, JSON.stringify({ t: Date.now(), rss: m.rss, heapUsed: m.heapUsed, external: m.external, arrayBuffers: m.arrayBuffers }));
    } catch {}
  }, 100);
  t.unref();
}
