//! `run_tests`: run one project's tests with its detected runner (port of `src/tools/run-tests.ts`).
use super::list_submodules::{list_submodules, SubmoduleState};
use super::Ctx;
use crate::paths::{rel_eq, rel_in_root, resolve_in_root};
use crate::spawn::RunOptions;
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RunnerKind {
    Dotnet,
    Go,
    Pnpm,
    Pytest,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTestsResult {
    pub ok: bool,
    pub project: String,
    pub runner: RunnerKind,
    pub command: String,
    pub passed: bool,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub truncated: bool,
    pub output: String,
}

const OUTPUT_TAIL: usize = 20_000;
pub const TIMEOUT_MS: u64 = 10 * 60_000;

fn filter_ok(f: &str) -> bool {
    !f.is_empty() && f.chars().count() <= 100 && !f.starts_with('-') && f.chars().all(|c| c.is_ascii_alphanumeric() || "_.:/\\-".contains(c))
}

pub fn detect(dir: &Path) -> Option<RunnerKind> {
    let names: Vec<String> = std::fs::read_dir(dir).ok()?.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    let has = |n: &str| names.iter().any(|x| x == n);
    if names.iter().any(|n| n.ends_with(".sln") || n.ends_with(".slnx") || n.ends_with(".csproj")) {
        return Some(RunnerKind::Dotnet);
    }
    if has("go.mod") {
        return Some(RunnerKind::Go);
    }
    if has("package.json") {
        return Some(RunnerKind::Pnpm);
    }
    if ["pyproject.toml", "pytest.ini", "setup.cfg", "conftest.py"].iter().any(|n| has(n)) {
        return Some(RunnerKind::Pytest);
    }
    None
}

pub fn build(kind: RunnerKind, filter: Option<&str>) -> (&'static str, Vec<String>) {
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let mut args;
    let cmd = match kind {
        RunnerKind::Dotnet => {
            args = s(&["test", "--nologo"]);
            if let Some(f) = filter {
                args.extend(s(&["--filter", f]));
            }
            "dotnet"
        }
        RunnerKind::Go => {
            args = s(&["test", "./..."]);
            if let Some(f) = filter {
                args.extend(s(&["-run", f]));
            }
            "go"
        }
        RunnerKind::Pnpm => {
            args = s(&["test"]);
            if let Some(f) = filter {
                args.extend(s(&["--", "-t", f]));
            }
            "pnpm"
        }
        RunnerKind::Pytest => {
            args = s(&["-q"]);
            if let Some(f) = filter {
                args.extend(s(&["-k", f]));
            }
            "pytest"
        }
    };
    (cmd, args)
}

/// The last `n` characters of `s`.
fn last_chars(s: &str, n: usize) -> String {
    let count = s.chars().count();
    if count <= n {
        return s.to_string();
    }
    s.chars().skip(count - n).collect()
}

/// Run the project's tests. `project` must be a known, initialized submodule path.
pub async fn run_tests(ctx: &Ctx, project: &str, filter: Option<&str>) -> Result<RunTestsResult, String> {
    if let Some(f) = filter {
        if !filter_ok(f) {
            return Err("Invalid filter: use only letters, digits and . : / \\ _ - (max 100 chars, not starting with '-')".to_string());
        }
    }
    let abs = resolve_in_root(&ctx.root, project)?;
    let want = rel_in_root(&ctx.root, &abs).ok_or_else(|| format!("Path is outside the workspace root: {project}"))?;
    let subs = list_submodules(ctx).await?;
    let sub = subs.iter().find(|s| rel_eq(&s.path, &want)).ok_or_else(|| format!("Unknown project: {project} (must be a submodule path; see list_submodules)"))?;
    let rel = sub.path.clone();
    if sub.state == SubmoduleState::Uninitialized || !abs.exists() {
        return Err(format!("Project is not initialized: {rel}"));
    }
    let kind = detect(&abs).ok_or_else(|| format!("No test runner detected in {rel} (looked for dotnet/go/pnpm/pytest markers)"))?;
    let (command, args) = build(kind, filter);
    let opts = RunOptions::new(&abs).timeout_ms(TIMEOUT_MS).max_output_bytes(2_000_000).tail(true);
    let r = ctx.runner.run(command, &args, opts).await?;
    let combined = if r.stderr.is_empty() { r.stdout.clone() } else { format!("{}\n[stderr]\n{}", r.stdout, r.stderr) };
    let long = combined.chars().count() > OUTPUT_TAIL;
    Ok(RunTestsResult {
        ok: true,
        project: rel,
        runner: kind,
        command: std::iter::once(command.to_string()).chain(args.iter().cloned()).collect::<Vec<_>>().join(" "),
        passed: r.code == Some(0) && !r.timed_out,
        exit_code: r.code,
        timed_out: r.timed_out,
        truncated: r.truncated || long,
        output: if long { last_chars(&combined, OUTPUT_TAIL) } else { combined },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filter_charset_matches_the_typescript_pattern() {
        for ok in ["TestFoo", "a.b:c/d\\e-f_g", &"x".repeat(100)] {
            assert!(filter_ok(ok), "{ok}");
        }
        for bad in ["", "-x", "a b", "a;b", "a&b", "caf\u{e9}", &"x".repeat(101), "a\n"] {
            assert!(!filter_ok(bad), "{bad:?}");
        }
    }

    #[test]
    fn builds_fixed_commands() {
        assert_eq!(build(RunnerKind::Dotnet, None), ("dotnet", vec!["test".to_string(), "--nologo".to_string()]));
        assert_eq!(build(RunnerKind::Go, Some("TestX")).1, ["test", "./...", "-run", "TestX"]);
        assert_eq!(build(RunnerKind::Pnpm, Some("t")).1, ["test", "--", "-t", "t"]);
        assert_eq!(build(RunnerKind::Pytest, Some("k")).1, ["-q", "-k", "k"]);
    }

    #[test]
    fn last_chars_counts_characters_not_bytes() {
        assert_eq!(last_chars("héllo", 3), "llo");
        assert_eq!(last_chars("ab", 5), "ab");
    }
}
