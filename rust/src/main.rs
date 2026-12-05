use rmcp::{transport::stdio, ServiceExt};
use workspaces_mcp::paths::find_root;
use workspaces_mcp::server::WorkspacesServer;
use workspaces_mcp::tools::Ctx;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let env_root = std::env::var("WORKSPACES_ROOT").ok();
    let cwd = std::env::current_dir()?;
    let root = match find_root(env_root.as_deref(), &cwd) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };
    let service = WorkspacesServer::new(Ctx::new(&root)).serve(stdio()).await?;
    eprintln!("workspaces-mcp ready (root: {})", root.display()); // stdout is reserved for MCP
    service.waiting().await?;
    Ok(())
}
