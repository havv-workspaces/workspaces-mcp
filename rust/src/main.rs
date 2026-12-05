use rmcp::{tool, tool_router, transport::stdio, ServiceExt};

#[derive(Clone)]
struct Server;

#[tool_router(server_handler)]
impl Server {
    #[tool(description = "Health check")]
    fn ping(&self) -> String {
        "pong".to_string()
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let service = Server.serve(stdio()).await?;
    service.waiting().await?;
    Ok(())
}
