//! MCP server: registers the five tools with the same names, descriptions and input schemas as `src/server.ts`.
use crate::limits::{fit_response, Limits};
use crate::tools::{bump_pointer::bump_pointer, get_capacity::get_capacity, list_submodules::list_submodules, run_tests::run_tests, sync_status::sync_status, sync_status::SyncOptions, Ctx};
use rmcp::{
    handler::server::wrapper::Parameters,
    model::{CallToolResult, ContentBlock},
    schemars::{self, JsonSchema},
    tool, tool_handler, tool_router, ServerHandler,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

pub const TOOL_NAMES: [&str; 5] = ["list_submodules", "sync_status", "run_tests", "bump_pointer", "get_capacity"];

#[derive(Debug, Deserialize, JsonSchema)]
pub struct RunTestsParams {
    #[schemars(length(min = 1))]
    pub project: String,
    // `default` + `with` keep the advertised schema the same as the TypeScript server: an optional plain string, not nullable.
    #[serde(default)]
    #[schemars(with = "String", length(max = 100))]
    pub filter: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct BumpParams {
    #[schemars(length(min = 1))]
    pub path: String,
    #[serde(default)]
    #[schemars(with = "bool")]
    pub confirm: Option<bool>,
}

#[derive(Clone)]
pub struct WorkspacesServer {
    ctx: Arc<Ctx>,
    capacity_file: Option<PathBuf>,
}

impl WorkspacesServer {
    pub fn new(ctx: Ctx) -> Self {
        Self { ctx: Arc::new(ctx), capacity_file: None }
    }
    pub fn with_capacity_file(mut self, file: impl Into<PathBuf>) -> Self {
        self.capacity_file = Some(file.into());
        self
    }
}

fn text(v: &Value) -> ContentBlock {
    ContentBlock::text(serde_json::to_string_pretty(v).unwrap_or_else(|_| "{}".to_string()))
}

/// Success: bounded like the TypeScript `guard` (clean payloads that fit are unchanged).
fn ok(value: Value, mut limits: Limits) -> CallToolResult {
    CallToolResult::success(vec![text(&fit_response(value, &mut limits))])
}

fn fail(message: String) -> CallToolResult {
    CallToolResult::error(vec![text(&json!({ "ok": false, "error": { "code": "TOOL_ERROR", "message": message } }))])
}

fn finish<T: serde::Serialize>(r: Result<T, String>, limits: Limits) -> CallToolResult {
    match r.and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string())) {
        Ok(v) => ok(v, limits),
        Err(e) => fail(e),
    }
}

#[tool_router]
impl WorkspacesServer {
    #[tool(description = "List submodules of the workspaces monorepo (path, url, branch, pinned sha, state). Read-only.")]
    pub async fn list_submodules(&self) -> CallToolResult {
        finish(list_submodules(&self.ctx).await, Limits::new())
    }

    #[tool(description = "Per-submodule branch, dirty flag, ahead/behind upstream and root pointer drift, via local git. Read-only; does not fetch.")]
    pub async fn sync_status(&self) -> CallToolResult {
        let mut limits = Limits::new();
        let r = sync_status(&self.ctx, &mut limits, SyncOptions::default()).await;
        finish(r, limits)
    }

    #[tool(description = "Run the tests of one project (submodule path) with its detected runner (dotnet/go/pnpm/pytest). Optional filter is a simple test name.")]
    pub async fn run_tests(&self, Parameters(p): Parameters<RunTestsParams>) -> CallToolResult {
        finish(run_tests(&self.ctx, &p.project, p.filter.as_deref()).await, Limits::new())
    }

    #[tool(description = "Show the planned submodule pointer bump in the root repo (default). With confirm=true only runs `git add -- <path>`; never commits, fetches or pushes.")]
    pub async fn bump_pointer(&self, Parameters(p): Parameters<BumpParams>) -> CallToolResult {
        finish(bump_pointer(&self.ctx, &p.path, p.confirm == Some(true)).await, Limits::new())
    }

    #[tool(description = "Read and validate this machine's llm-bench capacity.json (schema v1) and return recommendations (parallelAgents.safe/max, models). Read-only.")]
    pub async fn get_capacity(&self) -> CallToolResult {
        ok(get_capacity(self.capacity_file.as_deref()), Limits::new())
    }
}

#[tool_handler(name = "workspaces-mcp", version = "0.1.0")]
impl ServerHandler for WorkspacesServer {}
