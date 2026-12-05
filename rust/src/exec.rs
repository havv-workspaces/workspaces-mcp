//! Command allowlist and the only way the server runs external programs (port of `src/exec.ts`).
//!
//! Every character class is written out in ASCII. The TypeScript patterns use `\w`, which is ASCII-only in
//! JavaScript but Unicode in the Rust `regex` crate, so `\w` must never be used here.
use crate::spawn::{spawn_bounded, RunOptions, RunResult};
use regex::Regex;
use std::collections::HashMap;
use std::fmt;
use std::sync::LazyLock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotAllowed(pub String);

impl fmt::Display for NotAllowed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Command not allowed: {}", self.0)
    }
}
impl std::error::Error for NotAllowed {}

fn deny<T>(reason: impl Into<String>) -> Result<T, NotAllowed> {
    Err(NotAllowed(reason.into()))
}

enum Matcher {
    Exact(&'static str),
    Pattern(Regex),
}

/// Allowed argv shape for a git subcommand (everything after the subcommand name).
#[derive(Default)]
struct Rule {
    /// Flags (no value) accepted anywhere.
    flags: Vec<Matcher>,
    /// `--name=value` flags with a validator for the value.
    value_flags: Vec<(&'static str, Regex)>,
    /// Positional args (not starting with '-') must match this.
    positionals: Option<&'static LazyLock<Regex>>,
    /// Max number of positionals.
    max_positionals: usize,
    /// Allow `--` followed by path args.
    paths: bool,
    /// Require exactly one of these argv lists (overrides everything else).
    exact: Vec<Vec<&'static str>>,
}

fn re(p: &str) -> Regex {
    Regex::new(p).expect("static pattern")
}

static REF: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_./@{}^~:-]+$"));
static SAFE_PATH: LazyLock<Regex> = LazyLock::new(|| re(r"^[^\x00\n\r]+$"));
static PNPM_FILTER: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_.:/\\-]+$"));
static DOTNET_FILTER: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_.=~!&|() <>-]+$"));
static GO_RUN: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_.^$|()*+?-]+$"));
static PYTEST_K: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_ .()-]+$"));

fn strs(v: &[&'static str]) -> Vec<Matcher> {
    v.iter().map(|s| Matcher::Exact(s)).collect()
}

static GIT: LazyLock<HashMap<&'static str, Rule>> = LazyLock::new(|| {
    let mut m: HashMap<&'static str, Rule> = HashMap::new();
    m.insert(
        "status",
        Rule {
            flags: strs(&["--porcelain", "--porcelain=v1", "--porcelain=v2", "--short", "-s", "-b", "--branch", "-uno", "--untracked-files=no", "--no-renames"]),
            ..Rule::default()
        },
    );
    m.insert(
        "rev-parse",
        Rule {
            flags: strs(&["--abbrev-ref", "--show-toplevel", "--git-dir", "--short", "--verify", "--is-inside-work-tree"]),
            positionals: Some(&REF),
            max_positionals: 2,
            ..Rule::default()
        },
    );
    m.insert("rev-list", Rule { flags: strs(&["--left-right", "--count"]), positionals: Some(&REF), max_positionals: 2, ..Rule::default() });
    m.insert(
        "diff",
        Rule {
            flags: strs(&[
                "--stat", "--name-only", "--name-status", "--numstat", "--raw", "--cached", "--staged", "--no-color", "--submodule=short", "--submodule=log",
                "--no-ext-diff", "--no-textconv",
            ]),
            positionals: Some(&REF),
            max_positionals: 2,
            paths: true,
            ..Rule::default()
        },
    );
    let mut log_flags = strs(&["--oneline", "-1"]);
    log_flags.push(Matcher::Pattern(re(r"^-n[0-9]+$")));
    m.insert(
        "log",
        Rule { flags: log_flags, value_flags: vec![("--format", re(r"^[%A-Za-z0-9_ ]+$"))], positionals: Some(&REF), max_positionals: 1, ..Rule::default() },
    );
    m.insert("ls-files", Rule { flags: strs(&["--stage", "-s", "-z"]), paths: true, ..Rule::default() });
    m.insert("ls-tree", Rule { positionals: Some(&REF), max_positionals: 1, paths: true, ..Rule::default() });
    m.insert("submodule", Rule { exact: vec![vec!["status"], vec!["status", "--recursive"]], ..Rule::default() });
    m
});

fn is_value(v: Option<&String>, re: &Regex) -> bool {
    matches!(v, Some(s) if !s.starts_with('-') && re.is_match(s))
}

fn check_rule(name: &str, args: &[String], rule: &Rule) -> Result<(), NotAllowed> {
    if !rule.exact.is_empty() {
        let hit = rule.exact.iter().any(|e| e.len() == args.len() && e.iter().zip(args).all(|(x, a)| x == a));
        return if hit { Ok(()) } else { deny(format!("{name} {}", args.join(" "))) };
    }
    let mut positionals = 0usize;
    for (i, a) in args.iter().enumerate() {
        if a == "--" {
            if !rule.paths {
                return deny(format!("{name}: '--' paths"));
            }
            for p in &args[i + 1..] {
                if !SAFE_PATH.is_match(p) {
                    return deny(format!("{name}: bad path"));
                }
            }
            return Ok(());
        }
        if a.starts_with('-') {
            if let Some(eq) = a.find('=').filter(|&e| e > 0) {
                if let Some((_, validator)) = rule.value_flags.iter().find(|(n, _)| *n == &a[..eq]) {
                    if !validator.is_match(&a[eq + 1..]) {
                        return deny(format!("{name}: bad value for {a}"));
                    }
                    continue;
                }
            }
            let allowed = rule.flags.iter().any(|m| match m {
                Matcher::Exact(s) => s == a,
                Matcher::Pattern(r) => r.is_match(a),
            });
            if !allowed {
                return deny(format!("{name}: flag {a}"));
            }
            continue;
        }
        positionals += 1;
        let ok = rule.positionals.is_some_and(|p| p.is_match(a)) && positionals <= rule.max_positionals;
        if !ok {
            return deny(format!("{name}: argument {a}"));
        }
    }
    Ok(())
}

/// Errors unless the (command, args) pair matches the allowlist.
pub fn assert_allowed(command: &str, args: &[String]) -> Result<(), NotAllowed> {
    if args.iter().any(|x| x.contains('\0')) {
        return deny("invalid argument");
    }
    let a = args;
    match command {
        "git" => {
            let Some(sub) = a.first() else { return deny("git global options") };
            if sub.starts_with('-') {
                return deny("git global options");
            }
            if sub == "add" {
                // Only `git add -- <path>`.
                if a.len() == 3 && a[1] == "--" && is_value(a.get(2), &SAFE_PATH) {
                    return Ok(());
                }
                return deny("git add (only `git add -- <path>`)");
            }
            let Some(rule) = GIT.get(sub.as_str()) else { return deny(format!("git {sub}")) };
            check_rule(&format!("git {sub}"), &a[1..], rule)
        }
        "pnpm" => {
            let first = a.first().map(String::as_str);
            let run_test = first == Some("run") && a.get(1).map(String::as_str) == Some("test");
            if first != Some("test") && !run_test {
                return deny(format!("pnpm {}", a.join(" ")));
            }
            let rest = &a[if first == Some("run") { 2 } else { 1 }..];
            if rest.is_empty() {
                return Ok(());
            }
            if rest.len() == 3 && rest[0] == "--" && rest[1] == "-t" && is_value(rest.get(2), &PNPM_FILTER) {
                return Ok(());
            }
            deny(format!("pnpm {}", a.join(" ")))
        }
        "dotnet" => {
            if a.first().map(String::as_str) != Some("test") {
                return deny(format!("dotnet {}", a.first().map(String::as_str).unwrap_or("")));
            }
            let rest = &a[1..];
            let mut i = 0;
            while i < rest.len() {
                let x = &rest[i];
                if x == "--nologo" {
                    i += 1;
                    continue;
                }
                if x == "--filter" && is_value(rest.get(i + 1), &DOTNET_FILTER) {
                    i += 2;
                    continue;
                }
                return deny(format!("dotnet test {x}"));
            }
            Ok(())
        }
        "go" => {
            if a.first().map(String::as_str) != Some("test") || a.get(1).map(String::as_str) != Some("./...") {
                return deny(format!("go {}", a.join(" ")));
            }
            let rest = &a[2..];
            if rest.is_empty() {
                return Ok(());
            }
            if rest.len() == 2 && rest[0] == "-run" && is_value(rest.get(1), &GO_RUN) {
                return Ok(());
            }
            deny(format!("go {}", a.join(" ")))
        }
        "pytest" => {
            let mut i = 0;
            while i < a.len() {
                let x = &a[i];
                if x == "-q" {
                    i += 1;
                    continue;
                }
                if x == "-k" && is_value(a.get(i + 1), &PYTEST_K) {
                    i += 2;
                    continue;
                }
                return deny(format!("pytest {x}"));
            }
            Ok(())
        }
        "devctl" => {
            if a.len() == 1 && a[0] == "status" {
                Ok(())
            } else {
                deny(format!("devctl {}", a.join(" ")))
            }
        }
        other => deny(other),
    }
}

/// Validate against the allowlist, then spawn with no shell.
pub async fn run_allowed(command: &str, args: &[String], opts: &RunOptions) -> Result<RunResult, Box<dyn std::error::Error + Send + Sync>> {
    assert_allowed(command, args)?;
    let mut file = command.to_string();
    let mut argv: Vec<String> = args.to_vec();
    // Windows: pnpm is a .cmd shim which cannot be spawned directly. Its arguments were validated above against a
    // strict charset (no spaces or cmd metacharacters).
    if cfg!(windows) && command == "pnpm" {
        file = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
        argv = ["/d", "/c", "pnpm.cmd"].iter().map(|s| s.to_string()).chain(args.iter().cloned()).collect();
    }
    let mut env = HashMap::new();
    env.insert("GIT_TERMINAL_PROMPT".to_string(), "0".to_string());
    env.insert("GIT_OPTIONAL_LOCKS".to_string(), "0".to_string());
    Ok(spawn_bounded(&file, &argv, opts, &env).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn character_classes_are_ascii_only() {
        // JavaScript's \w is ASCII; a Unicode letter must not sneak into a filter or ref.
        assert!(assert_allowed("pnpm", &v(&["test", "--", "-t", "caf\u{e9}"])).is_err());
        assert!(assert_allowed("pytest", &v(&["-k", "n\u{f6}pe"])).is_err());
        assert!(assert_allowed("git", &v(&["rev-parse", "\u{ff21}BC"])).is_err());
        assert!(assert_allowed("go", &v(&["test", "./...", "-run", "T\u{e9}st"])).is_err());
        // while a plain ASCII one passes
        assert!(assert_allowed("pnpm", &v(&["test", "--", "-t", "cafe"])).is_ok());
    }

    #[test]
    fn dollar_matches_only_at_the_very_end() {
        // A trailing newline must not slip past `$` (it can in some regex flavours).
        assert!(assert_allowed("pnpm", &v(&["test", "--", "-t", "a\n"])).is_err());
        assert!(assert_allowed("git", &v(&["rev-parse", "HEAD\n"])).is_err());
    }

    #[test]
    fn nul_is_rejected_everywhere() {
        assert!(assert_allowed("git", &v(&["status", "a\0b"])).is_err());
    }

    #[test]
    fn empty_args_and_unknown_commands() {
        assert!(assert_allowed("git", &[]).is_err());
        assert!(assert_allowed("", &[]).is_err());
        assert!(assert_allowed("GIT", &v(&["status"])).is_err());
    }
}
