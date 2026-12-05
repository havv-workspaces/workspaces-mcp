import type { Runner } from "./exec.js";
import type { Limits } from "./limits.js";

export interface ToolContext {
  root: string;
  run: Runner;
  /** Per tool call: tools record timeouts and omissions here; the server attaches it to the response. */
  limits?: Limits;
}
