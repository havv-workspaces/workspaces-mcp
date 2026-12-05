//! `sync_status`: bounded per-submodule status (port of `src/tools/sync-status.ts`). Never fetches or writes.
use super::list_submodules::{derive_state, read_recorded, Recorded, SubmoduleState};
use super::{limited, Ctx, GIT_CONCURRENCY};
use crate::limits::{cap_list, Limits};
use crate::spawn::{RunOptions, RunResult};
use serde::Serialize;
use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncEntry {
    pub path: String,
    pub state: SubmoduleState,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub dirty: Option<bool>,
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
    pub pointer_drift: bool,
    /// Tracked files whose content differs (staged or not); -1 means "more than could be counted". None when unknown.
    pub tracked_changes: Option<i64>,
    /// The submodule has untracked, not-ignored files. None when unknown.
    pub untracked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<&'static str>,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct BranchStatus {
    /// Branch name; "HEAD" when detached; None when unborn.
    pub branch: Option<String>,
    pub head: Option<String>,
    pub upstream: Option<String>,
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
    pub dirty: bool,
}

/// Parse the output of `git status --porcelain=v2 --branch`.
pub fn parse_porcelain_v2(text: &str) -> BranchStatus {
    let mut st = BranchStatus::default();
    for line in text.lines() {
        if line.is_empty() {
            continue;
        }
        let Some(rest) = line.strip_prefix("# ") else {
            st.dirty = true; // 1/2/u (changed), ? (untracked), ! (ignored, not requested)
            continue;
        };
        let (key, val) = rest.split_once(' ').unwrap_or((rest, ""));
        match key {
            "branch.oid" => st.head = if val == "(initial)" { None } else { Some(val.to_string()) },
            "branch.head" => st.branch = Some(if val == "(detached)" { "HEAD".to_string() } else { val.to_string() }),
            "branch.upstream" => st.upstream = Some(val.to_string()),
            "branch.ab" => {
                if let Some((a, b)) = val.strip_prefix('+').and_then(|v| v.split_once(" -")) {
                    if let (Ok(a), Ok(b)) = (a.parse(), b.parse()) {
                        st.ahead = Some(a);
                        st.behind = Some(b);
                    }
                }
            }
            _ => {}
        }
    }
    if st.head.is_none() {
        st.branch = None; // unborn branch
    }
    st
}

/// Count change lines of `git status --porcelain=v2`: tracked entries (candidates) and whether any untracked file exists.
pub fn parse_changes(text: &str) -> (usize, bool) {
    let (mut tracked, mut untracked) = (0, false);
    for line in text.lines() {
        if line.is_empty() || line.starts_with("# ") {
            continue;
        }
        if line.starts_with("? ") {
            untracked = true;
        } else if !line.starts_with("! ") {
            tracked += 1;
        }
    }
    (tracked, untracked)
}

const OUT_CAP: usize = 256 * 1024;
pub const DEFAULT_DEADLINE_MS: u64 = 45_000;
pub const DEFAULT_CALL_MS: u64 = 30_000;

#[derive(Debug, Clone, Copy)]
pub struct SyncOptions {
    /// Whole-tool budget; entries not started in time are reported as skipped.
    pub deadline_ms: u64,
    /// Timeout of one git call (also shortened to the time left).
    pub per_call_ms: u64,
}

impl Default for SyncOptions {
    fn default() -> Self {
        Self { deadline_ms: DEFAULT_DEADLINE_MS, per_call_ms: DEFAULT_CALL_MS }
    }
}

pub struct Probe {
    pub status: Option<BranchStatus>,
    pub tracked_changes: Option<i64>,
    pub untracked: Option<bool>,
    pub timed_out: bool,
}

fn none(timed_out: bool) -> Probe {
    Probe { status: None, tracked_changes: None, untracked: None, timed_out }
}

/// Distinct file names in `git diff --name-only` runs; -1 when any output was cut at the cap.
fn count_names(outs: &[&RunResult]) -> i64 {
    if outs.iter().any(|o| o.truncated) {
        return -1;
    }
    outs.iter().flat_map(|o| o.stdout.lines()).filter(|l| !l.is_empty()).collect::<HashSet<_>>().len() as i64
}

/// One `git status` for branch, ahead/behind and change candidates. Only when it lists tracked changes are two
/// `git diff --name-only` runs added: with GIT_OPTIONAL_LOCKS=0 `status` keeps listing files that differ only by line
/// endings (autocrlf), `diff` does not, and that is the definition of "dirty" devctl uses. Nothing here writes.
pub async fn probe(ctx: &Ctx, abs: &Path, call_ms: u64) -> Probe {
    let opts = || RunOptions::new(abs).timeout_ms(call_ms).max_output_bytes(OUT_CAP);
    let res = match ctx.git_opts(abs, &["status", "--porcelain=v2", "--branch"], opts()).await {
        Ok(r) => r,
        Err(_) => return none(false),
    };
    if res.timed_out {
        return none(true);
    }
    if res.code != Some(0) {
        return none(false);
    }
    let status = parse_porcelain_v2(&res.stdout);
    let (tracked, untracked) = parse_changes(&res.stdout);
    if res.truncated && tracked == 0 {
        // the cap was hit before any tracked entry: unknown-but-many rather than clean
        return Probe { status: Some(status), tracked_changes: Some(-1), untracked: Some(untracked), timed_out: false };
    }
    if tracked == 0 {
        return Probe { status: Some(status), tracked_changes: Some(0), untracked: Some(untracked), timed_out: false };
    }
    let unstaged = ctx.git_opts(abs, &["diff", "--name-only"], opts()).await;
    let staged = ctx.git_opts(abs, &["diff", "--cached", "--name-only"], opts()).await;
    let (Ok(u), Ok(s)) = (unstaged, staged) else {
        return Probe { status: Some(status), tracked_changes: None, untracked: Some(untracked), timed_out: false };
    };
    if u.timed_out || s.timed_out {
        return Probe { status: Some(status), tracked_changes: None, untracked: Some(untracked), timed_out: true };
    }
    if u.code != Some(0) || s.code != Some(0) {
        return Probe { status: Some(status), tracked_changes: None, untracked: Some(untracked), timed_out: false };
    }
    Probe { status: Some(status), tracked_changes: Some(count_names(&[&u, &s])), untracked: Some(untracked), timed_out: false }
}

/// Content-based dirty check of one work tree (same semantics as sync_status); None when git could not tell.
pub struct DirtyState {
    pub dirty: Option<bool>,
    pub tracked_changes: Option<i64>,
    pub untracked: Option<bool>,
    pub timed_out: bool,
}

pub async fn dirty_state(ctx: &Ctx, abs: &Path, call_ms: u64) -> DirtyState {
    let p = probe(ctx, abs, call_ms).await;
    let Some(status) = &p.status else {
        return DirtyState { dirty: None, tracked_changes: None, untracked: None, timed_out: p.timed_out };
    };
    let dirty = if p.tracked_changes.is_none() && p.untracked.is_none() { status.dirty } else { p.tracked_changes != Some(0) || p.untracked == Some(true) };
    DirtyState { dirty: Some(dirty), tracked_changes: p.tracked_changes, untracked: p.untracked, timed_out: p.timed_out }
}

fn base(r: &Recorded, state: SubmoduleState) -> SyncEntry {
    SyncEntry {
        path: r.entry.path.clone(),
        state,
        branch: None,
        head: None,
        dirty: None,
        ahead: None,
        behind: None,
        pointer_drift: state == SubmoduleState::Modified,
        tracked_changes: None,
        untracked: None,
        timed_out: None,
        skipped: None,
    }
}

/// One entry: skipped when the deadline passed, otherwise probed with a timeout shortened to the time left.
async fn entry_for(ctx: &Ctx, r: &Recorded, opts: SyncOptions, start: Instant) -> SyncEntry {
    let left = Duration::from_millis(opts.deadline_ms).saturating_sub(start.elapsed());
    if left.is_zero() {
        let mut e = base(r, SubmoduleState::Uninitialized);
        e.skipped = Some("deadline");
        return e;
    }
    let call_ms = opts.per_call_ms.min(left.as_millis() as u64).max(1);
    let p = match r.abs.as_ref().filter(|_| r.populated && r.recorded.is_some()) {
        Some(abs) => probe(ctx, abs, call_ms).await,
        None => none(false),
    };
    let (_, state) = derive_state(r, p.status.as_ref().and_then(|s| s.head.as_deref()));
    let mut e = base(r, state);
    if p.timed_out {
        e.timed_out = Some(true);
    }
    if state != SubmoduleState::Uninitialized {
        if let Some(s) = &p.status {
            e.branch = s.branch.clone();
            e.head = s.head.clone();
            e.ahead = s.ahead;
            e.behind = s.behind;
            e.tracked_changes = p.tracked_changes;
            e.untracked = p.untracked;
            e.dirty = Some(if p.tracked_changes.is_none() && p.untracked.is_none() { s.dirty } else { p.tracked_changes != Some(0) || p.untracked == Some(true) });
        }
    }
    e
}

/// One bounded `git status` per submodule, in parallel; slow or stuck repos are flagged, never fatal.
pub async fn sync_status(ctx: &Ctx, limits: &mut Limits, opts: SyncOptions) -> Result<Vec<SyncEntry>, String> {
    let recs = read_recorded(ctx).await?;
    let start = Instant::now();
    let entries = limited(recs.iter().map(|r| entry_for(ctx, r, opts, start)).collect(), GIT_CONCURRENCY).await;
    for e in &entries {
        if e.timed_out == Some(true) {
            limits.timed_out.push(e.path.clone());
        }
    }
    Ok(cap_list(entries, "entries", limits))
}

#[cfg(test)]
mod tests {
    use super::*;

    const OID: &str = "0123456789abcdef0123456789abcdef01234567";

    #[test]
    fn parses_branch_ahead_behind_and_dirty() {
        let t = format!("# branch.oid {OID}\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -3\n1 .M N... 100644 100644 100644 a b f\n");
        assert_eq!(parse_porcelain_v2(&t), BranchStatus { branch: Some("main".into()), head: Some(OID.into()), upstream: Some("origin/main".into()), ahead: Some(2), behind: Some(3), dirty: true });
    }

    #[test]
    fn clean_detached_and_unborn() {
        let clean = parse_porcelain_v2(&format!("# branch.oid {OID}\n# branch.head dev\n# branch.ab +0 -0\n"));
        assert!(!clean.dirty && clean.ahead == Some(0));
        assert_eq!(parse_porcelain_v2(&format!("# branch.oid {OID}\n# branch.head (detached)\n")).branch.as_deref(), Some("HEAD"));
        let unborn = parse_porcelain_v2("# branch.oid (initial)\n# branch.head main\n");
        assert_eq!((unborn.head, unborn.branch), (None, None));
        let none = parse_porcelain_v2(&format!("# branch.oid {OID}\n# branch.head topic\n"));
        assert_eq!((none.upstream, none.ahead, none.behind), (None, None, None));
    }

    #[test]
    fn untracked_only_and_unmerged_are_dirty() {
        assert!(parse_porcelain_v2(&format!("# branch.oid {OID}\n# branch.head m\n? x\n")).dirty);
        assert!(parse_porcelain_v2(&format!("# branch.oid {OID}\n# branch.head m\nu UU N... 1 1 1 1 a b c\n")).dirty);
    }

    #[test]
    fn counts_tracked_lines_and_flags_untracked_separately() {
        let t = "# branch.oid abc\n# branch.head m\n1 .M N... 1 1 1 a b f\n2 R. N... 1 1 1 a b R100 x\ty\n? new\n";
        assert_eq!(parse_changes(t), (2, true));
        assert_eq!(parse_changes("# branch.head m\n"), (0, false));
        assert_eq!(parse_changes("# branch.head m\n? only\n"), (0, true));
        assert_eq!(parse_changes("# branch.head m\n! ignored\n"), (0, false));
    }
}
