import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolContext } from "./context.js";
import { bumpPointer } from "./tools/bump-pointer.js";
import { getCapacity } from "./tools/get-capacity.js";
import { listSubmodules } from "./tools/list-submodules.js";
import { runTests } from "./tools/run-tests.js";
import { syncStatus } from "./tools/sync-status.js";
import { fitResponse, newLimits } from "./limits.js";
import { VERSION } from "./version.js";

type Reply = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (data: unknown): Reply => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown): Reply => ({
  content: [{ type: "text", text: JSON.stringify({ ok: false, error: { code: "TOOL_ERROR", message: e instanceof Error ? e.message : String(e) } }, null, 2) }],
  isError: true,
});
const guard = async (ctx: ToolContext, fn: (c: ToolContext) => Promise<unknown>): Promise<Reply> => {
  const limits = newLimits();
  try {
    return ok(fitResponse(await fn({ ...ctx, limits }), limits));
  } catch (e) {
    return fail(e);
  }
};

export const TOOL_NAMES = ["list_submodules", "sync_status", "run_tests", "bump_pointer", "get_capacity"] as const;

export function createServer(ctx: ToolContext, opts: { capacityFile?: string } = {}): McpServer {
  const server = new McpServer({ name: "workspaces-mcp", version: VERSION });

  server.registerTool(
    "list_submodules",
    { description: "List submodules of the workspaces monorepo (path, url, branch, pinned sha, state). Read-only." },
    () => guard(ctx, (c) => listSubmodules(c)),
  );

  server.registerTool(
    "sync_status",
    { description: "Per-submodule branch, dirty flag, ahead/behind upstream and root pointer drift, via local git. Read-only; does not fetch." },
    () => guard(ctx, (c) => syncStatus(c)),
  );

  server.registerTool(
    "run_tests",
    {
      description: "Run the tests of one project (submodule path) with its detected runner (dotnet/go/pnpm/pytest). Optional filter is a simple test name.",
      inputSchema: { project: z.string().min(1), filter: z.string().max(100).optional() },
    },
    ({ project, filter }) => guard(ctx, (c) => runTests(c, { project, filter })),
  );

  server.registerTool(
    "bump_pointer",
    {
      description: "Show the planned submodule pointer bump in the root repo (default). With confirm=true only runs `git add -- <path>`; never commits, fetches or pushes.",
      inputSchema: { path: z.string().min(1), confirm: z.boolean().optional() },
    },
    ({ path, confirm }) => guard(ctx, (c) => bumpPointer(c, { path, confirm })),
  );

  server.registerTool(
    "get_capacity",
    { description: "Read and validate this machine's llm-bench capacity.json (schema v1) and return recommendations (parallelAgents.safe/max, models). Read-only." },
    () => guard(ctx, () => getCapacity(opts.capacityFile ? { file: opts.capacityFile } : {})),
  );

  return server;
}
