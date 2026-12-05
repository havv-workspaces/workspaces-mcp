//! `list_submodules` and the shared reading of `.gitmodules` + the root index (port of `src/tools/list-submodules.ts`).
use super::{limited, Ctx, GIT_CONCURRENCY};
use crate::paths::resolve_in_root;
use serde::Serialize;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SubmoduleState {
    Ok,
    Modified,
    Uninitialized,
    Conflict,
}

#[derive(Debug, Clone, Serialize)]
pub struct Submodule {
    pub name: String,
    pub path: String,
    pub url: Option<String>,
    pub branch: Option<String>,
    pub sha: Option<String>,
    pub state: SubmoduleState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitmodulesEntry {
    pub name: String,
    pub path: String,
    pub url: Option<String>,
    pub branch: Option<String>,
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

pub fn parse_gitmodules(text: &str) -> Vec<GitmodulesEntry> {
    let mut out = Vec::new();
    let mut cur: Option<std::collections::HashMap<String, String>> = None;
    let mut name = String::new();
    let flush = |cur: &Option<std::collections::HashMap<String, String>>, name: &str, out: &mut Vec<GitmodulesEntry>| {
        if let Some(c) = cur {
            if let Some(p) = c.get("path").filter(|p| !p.is_empty()) {
                out.push(GitmodulesEntry { name: name.to_string(), path: p.clone(), url: c.get("url").cloned(), branch: c.get("branch").cloned() });
            }
        }
    };
    for raw in text.lines() {
        let line = raw.trim();
        if let Some(rest) = line.strip_prefix("[submodule") {
            let rest = rest.trim_start();
            if rest.starts_with('"') && rest.ends_with("\"]") && rest.len() >= 3 {
                flush(&cur, &name, &mut out);
                name = rest[1..rest.len() - 2].to_string();
                cur = Some(Default::default());
                continue;
            }
        }
        if let Some(eq) = line.find('=') {
            let key = line[..eq].trim_end();
            if !key.is_empty() && key.chars().all(|c| is_word(c) || c == '-') {
                if let Some(c) = cur.as_mut() {
                    c.insert(key.to_ascii_lowercase(), line[eq + 1..].trim_start().to_string());
                }
            }
        }
    }
    flush(&cur, &name, &mut out);
    out
}

pub fn read_gitmodules(root: &std::path::Path) -> Vec<GitmodulesEntry> {
    std::fs::read_to_string(root.join(".gitmodules")).map(|t| parse_gitmodules(&t)).unwrap_or_default()
}

const ZERO_SHA: &str = "0000000000000000000000000000000000000000";

/// What the root repo records for one `.gitmodules` entry.
#[derive(Debug, Clone)]
pub struct Recorded {
    pub entry: GitmodulesEntry,
    /// Commit recorded in the root index (gitlink), None when the path is not a gitlink.
    pub recorded: Option<String>,
    /// Gitlink has unmerged index stages.
    pub conflict: bool,
    /// Absolute path when it resolves inside the root.
    pub abs: Option<PathBuf>,
    /// Submodule work tree has its own `.git` (file or directory).
    pub populated: bool,
}

/// `160000 <sha> <stage>\t<path>` -> (sha, stage, path)
fn parse_stage_line(line: &str) -> Option<(&str, char, &str)> {
    let rest = line.strip_prefix("160000 ")?;
    let (sha, rest) = rest.split_at_checked(40)?;
    if !sha.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return None;
    }
    let rest = rest.strip_prefix(' ')?;
    let mut chars = rest.chars();
    let stage = chars.next().filter(|c| c.is_ascii_digit())?;
    let path = chars.as_str().strip_prefix('\t')?;
    (!path.is_empty()).then_some((sha, stage, path))
}

pub async fn read_recorded(ctx: &Ctx) -> Result<Vec<Recorded>, String> {
    let entries = read_gitmodules(&ctx.root);
    if entries.is_empty() {
        return Ok(Vec::new());
    }
    let resolved: Vec<Option<PathBuf>> = entries.iter().map(|e| resolve_in_root(&ctx.root, &e.path).ok()).collect();
    let paths: Vec<&str> = entries.iter().zip(&resolved).filter(|(_, r)| r.is_some()).map(|(e, _)| e.path.as_str()).collect();
    let mut recorded: std::collections::HashMap<String, (String, bool)> = Default::default();
    if !paths.is_empty() {
        // -z: NUL-separated and unquoted, so paths with non-ASCII characters or spaces are not octal-escaped
        let mut args = vec!["ls-files", "--stage", "-z", "--"];
        args.extend(paths.iter().copied());
        let r = ctx.git(&ctx.root, &args, 30_000).await?;
        if r.code != Some(0) {
            return Err(format!("git ls-files failed: {}", r.stderr.trim()));
        }
        for line in r.stdout.split('\0') {
            if let Some((sha, stage, path)) = parse_stage_line(line) {
                let cur = recorded.get(path).cloned();
                let conflict = cur.as_ref().is_some_and(|c| c.1) || stage != '0';
                let sha = cur.map(|c| c.0).unwrap_or_else(|| sha.to_string());
                recorded.insert(path.to_string(), (sha, conflict));
            }
        }
    }
    Ok(entries
        .into_iter()
        .zip(resolved)
        .map(|(e, abs)| {
            let rec = recorded.get(&e.path);
            let populated = abs.as_ref().is_some_and(|a| a.join(".git").exists());
            Recorded { recorded: rec.map(|r| r.0.clone()), conflict: rec.is_some_and(|r| r.1), abs, populated, entry: e }
        })
        .collect())
}

/// Same semantics as the flags of `git submodule status`: ' ' ok, '+' HEAD differs, '-' not initialized, 'U' conflict.
pub fn derive_state(r: &Recorded, head: Option<&str>) -> (Option<String>, SubmoduleState) {
    let Some(rec) = &r.recorded else { return (None, SubmoduleState::Uninitialized) };
    if r.conflict {
        return (Some(ZERO_SHA.to_string()), SubmoduleState::Conflict);
    }
    match head {
        Some(h) if r.populated => (Some(h.to_string()), if h == rec { SubmoduleState::Ok } else { SubmoduleState::Modified }),
        _ => (Some(rec.clone()), SubmoduleState::Uninitialized),
    }
}

pub fn to_submodule(r: &Recorded, head: Option<&str>) -> Submodule {
    let (sha, state) = derive_state(r, head);
    Submodule { name: r.entry.name.clone(), path: r.entry.path.clone(), url: r.entry.url.clone(), branch: r.entry.branch.clone(), sha, state }
}

/// HEAD of one populated, non-conflicted submodule; None when it cannot be read.
async fn head_of(ctx: &Ctx, r: &Recorded) -> Option<String> {
    let abs = r.abs.as_ref().filter(|_| r.populated && r.recorded.is_some() && !r.conflict)?;
    let h = ctx.git(abs, &["rev-parse", "HEAD"], 30_000).await.ok()?;
    (h.code == Some(0)).then(|| h.stdout.trim().to_string())
}

pub async fn list_submodules(ctx: &Ctx) -> Result<Vec<Submodule>, String> {
    let recs = read_recorded(ctx).await?;
    let heads = limited(recs.iter().map(|r| head_of(ctx, r)).collect(), GIT_CONCURRENCY).await;
    Ok(recs.iter().zip(heads).map(|(r, h)| to_submodule(r, h.as_deref())).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_names_paths_urls_and_branches() {
        let t = "[submodule \"api\"]\n\tpath = dotnet/apps/api\n\turl = https://x/y.git\n\tbranch = dev\n[submodule \"svc\"]\n  path=go/apps/svc\n  url = ../svc\n[submodule \"nopath\"]\n\turl = z\n";
        let e = parse_gitmodules(t);
        assert_eq!(e.len(), 2);
        assert_eq!(e[0], GitmodulesEntry { name: "api".into(), path: "dotnet/apps/api".into(), url: Some("https://x/y.git".into()), branch: Some("dev".into()) });
        assert_eq!(e[1].path, "go/apps/svc");
        assert_eq!(e[1].branch, None);
    }

    #[test]
    fn parses_a_path_with_spaces_and_unicode() {
        let e = parse_gitmodules("[submodule \"a b\"]\n\tpath = mods/ünï cödé app\n");
        assert_eq!(e[0].path, "mods/ünï cödé app");
    }

    #[test]
    fn stage_lines_parse_and_reject_garbage() {
        let sha = "a".repeat(40);
        assert_eq!(parse_stage_line(&format!("160000 {sha} 0\tmods/m0")), Some((sha.as_str(), '0', "mods/m0")));
        assert_eq!(parse_stage_line(&format!("100644 {sha} 0\tf")), None);
        assert_eq!(parse_stage_line(&format!("160000 {} 0\tf", "g".repeat(40))), None);
        assert_eq!(parse_stage_line(&format!("160000 {sha} 0\t")), None);
        assert_eq!(parse_stage_line(""), None);
    }
}
