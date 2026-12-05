//! The five tools. Each takes a [`Ctx`] (workspace root + how to run commands) and returns plain data.
use crate::exec::run_allowed;
use crate::spawn::{RunOptions, RunResult};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

pub mod bump_pointer;
pub mod get_capacity;
pub mod list_submodules;
pub mod run_tests;
pub mod sync_status;

/// Max concurrent git processes spawned per tool call.
pub const GIT_CONCURRENCY: usize = 6;

pub type RunFuture<'a> = Pin<Box<dyn Future<Output = Result<RunResult, String>> + Send + 'a>>;

/// How commands are run. The server uses [`AllowedRunner`]; tests plug in fakes.
pub trait Runner: Send + Sync {
    fn run<'a>(&'a self, command: &'a str, args: &'a [String], opts: RunOptions) -> RunFuture<'a>;
}

/// Runs commands through the allowlist.
pub struct AllowedRunner;

impl Runner for AllowedRunner {
    fn run<'a>(&'a self, command: &'a str, args: &'a [String], opts: RunOptions) -> RunFuture<'a> {
        Box::pin(async move { run_allowed(command, args, &opts).await.map_err(|e| e.to_string()) })
    }
}

pub struct Ctx {
    pub root: PathBuf,
    pub runner: Arc<dyn Runner>,
}

impl Ctx {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into(), runner: Arc::new(AllowedRunner) }
    }
    pub fn with_runner(root: impl Into<PathBuf>, runner: Arc<dyn Runner>) -> Self {
        Self { root: root.into(), runner }
    }
    /// Run `git <args>` in `cwd`.
    pub async fn git(&self, cwd: &Path, args: &[&str], timeout_ms: u64) -> Result<RunResult, String> {
        self.git_opts(cwd, args, RunOptions::new(cwd).timeout_ms(timeout_ms)).await
    }
    pub async fn git_opts(&self, _cwd: &Path, args: &[&str], opts: RunOptions) -> Result<RunResult, String> {
        let a: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        self.runner.run("git", &a, opts).await
    }
}

/// Poll the futures with at most `limit` running at once; results keep the order of `futs`.
/// (Takes ready-made futures, not a closure: a closure returning a future that borrows its argument runs into
/// higher-ranked lifetime inference errors once the result must be `Send`.)
pub async fn limited<Fut: Future>(futs: Vec<Fut>, limit: usize) -> Vec<Fut::Output> {
    use futures_util::stream::{self, StreamExt};
    stream::iter(futs).buffered(limit.max(1)).collect().await
}
