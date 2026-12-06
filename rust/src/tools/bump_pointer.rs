//! `bump_pointer`: show the planned submodule pointer bump in the root repo, or stage it with `confirm`
//! (port of `src/tools/bump-pointer.ts`). Never commits, fetches or pushes.
use super::list_submodules::{list_submodules, SubmoduleState};
use super::sync_status::dirty_state;
use super::Ctx;
use crate::paths::{rel_eq, rel_in_root, resolve_in_root};
use crate::spawn::RunOptions;
use serde::Serialize;

/// At most this many commits are listed in `sample`.
pub const SAMPLE_COMMITS: usize = 50;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BumpResult {
    pub path: String,
    pub confirmed: bool,
    /// Commit recorded in the root index/HEAD.
    pub from: Option<String>,
    /// Current HEAD of the submodule work tree.
    pub to: String,
    pub changed: bool,
    pub staged: bool,
    /// Work tree has content changes or untracked files (same definition as sync_status); None when git could not tell.
    pub submodule_dirty: Option<bool>,
    pub planned_command: String,
    /// One-line summary of the pointer change (`git diff --submodule=short`).
    pub diff: String,
    /// Commits in from..to; None when `from` is unknown or not in the submodule.
    pub commits: Option<u64>,
    /// The new commit lacks some recorded commits (behind or beside).
    pub rewind: bool,
    /// Newest commits of from..to as `<sha> <subject>` lines, at most SAMPLE_COMMITS.
    pub sample: Vec<String>,
}

pub async fn bump_pointer(ctx: &Ctx, path: &str, confirm: bool) -> Result<BumpResult, String> {
    let abs = resolve_in_root(&ctx.root, path)?;
    let want = rel_in_root(&ctx.root, &abs).ok_or_else(|| format!("Path is outside the workspace root: {path}"))?;
    let subs = list_submodules(ctx).await?;
    let sub = subs.iter().find(|s| rel_eq(&s.path, &want)).ok_or_else(|| format!("Not a submodule path: {path} (see list_submodules)"))?;
    let rel = sub.path.clone();
    if sub.state == SubmoduleState::Uninitialized {
        return Err(format!("Submodule is not initialized: {rel}"));
    }
    if sub.state == SubmoduleState::Conflict {
        return Err(format!("Submodule pointer has an unresolved merge conflict: {rel} (resolve it first)"));
    }

    let head = ctx.git(&abs, &["rev-parse", "HEAD"], 30_000).await?;
    if head.code != Some(0) {
        return Err(format!("Cannot read submodule HEAD: {}", head.stderr.trim()));
    }
    let to = head.stdout.trim().to_string();
    let idx = ctx.git(&ctx.root, &["ls-files", "--stage", "--", &rel], 30_000).await?;
    let from = idx.stdout.strip_prefix("160000 ").and_then(|r| r.get(..40)).filter(|s| s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())).map(str::to_string);
    let dirty = dirty_state(ctx, &abs, 30_000).await;
    let diff = ctx.git_opts(&ctx.root, &["diff", "--submodule=short", "--", &rel], RunOptions::new(&ctx.root).timeout_ms(30_000).max_output_bytes(8 * 1024)).await?;

    let changed = from.as_deref() != Some(to.as_str());
    let (mut commits, mut rewind, mut sample) = (None, false, Vec::new());
    if let (true, Some(f)) = (changed, from.as_deref()) {
        let fwd = ctx.git(&abs, &["rev-list", "--count", &format!("{f}..{to}")], 30_000).await?;
        let back = ctx.git(&abs, &["rev-list", "--count", &format!("{to}..{f}")], 30_000).await?;
        if fwd.code == Some(0) && back.code == Some(0) {
            let n: u64 = fwd.stdout.trim().parse().unwrap_or(0);
            commits = Some(n);
            rewind = back.stdout.trim().parse::<u64>().unwrap_or(0) > 0;
            if n > 0 {
                let opts = RunOptions::new(&abs).timeout_ms(30_000).max_output_bytes(32 * 1024);
                let log = ctx.git_opts(&abs, &["log", "--oneline", &format!("-n{SAMPLE_COMMITS}"), &format!("{f}..{to}")], opts).await?;
                if log.code == Some(0) {
                    sample = log.stdout.lines().filter(|l| !l.is_empty()).take(SAMPLE_COMMITS).map(str::to_string).collect();
                }
            }
        }
    }

    let mut staged = false;
    if confirm && changed {
        let add = ctx.git(&ctx.root, &["add", "--", &rel], 30_000).await?;
        if add.code != Some(0) {
            return Err(format!("git add failed: {}", add.stderr.trim()));
        }
        staged = true;
    }
    Ok(BumpResult {
        path: rel.clone(),
        confirmed: confirm,
        from,
        to,
        changed,
        staged,
        submodule_dirty: dirty.dirty,
        planned_command: format!("git add -- {rel}"),
        diff: diff.stdout.trim().to_string(),
        commits,
        rewind,
        sample,
    })
}
