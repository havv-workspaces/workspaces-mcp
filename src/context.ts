import type { Runner } from "./exec.js";

export interface ToolContext {
  root: string;
  run: Runner;
}
