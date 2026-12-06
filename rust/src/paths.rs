//! Workspace root discovery and path confinement (port of `src/paths.ts`).
use std::path::{Component, Path, PathBuf};

/// Drop the `\\?\` verbatim prefix that `canonicalize` adds on Windows, so paths compare like the ones Node returns.
pub fn simplify(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = p.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    p
}

pub fn realpath(p: &Path) -> std::io::Result<PathBuf> {
    std::fs::canonicalize(p).map(simplify)
}

/// `path.resolve(base, input)`: join, make absolute (against the current directory when still relative), then collapse
/// `.` and `..` lexically. No symlink resolution.
pub fn lexical_resolve(base: &Path, input: &str) -> PathBuf {
    let joined = if Path::new(input).is_absolute() { PathBuf::from(input) } else { base.join(input) };
    let joined = std::path::absolute(&joined).unwrap_or(joined);
    let mut out = PathBuf::new();
    for c in joined.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Comparison key. Only on Windows is a backslash a separator and are names case-insensitive. On Unix a backslash is
/// an ordinary filename character and must not be rewritten: that would let `/ws\evil` pass as inside `/ws`.
fn key(p: &Path) -> String {
    let s = p.to_string_lossy().into_owned();
    if cfg!(windows) {
        s.replace('\\', "/").to_lowercase()
    } else {
        s
    }
}

/// `target` equals `root` or lies below it (component-wise, so `root-evil` is not inside `root`).
pub fn is_inside(root: &Path, target: &Path) -> bool {
    let (r, t) = (key(root), key(target));
    let r = r.trim_end_matches('/');
    t == r || t.starts_with(&format!("{r}/"))
}

/// Path of `abs` below `root` with `/` separators, keeping the case of `abs`; None when `abs` is not inside `root`.
/// Unlike `Path::strip_prefix` this honours the platform comparison of `is_inside` (case-insensitive on Windows).
pub fn rel_in_root(root: &Path, abs: &Path) -> Option<String> {
    if !is_inside(root, abs) {
        return None;
    }
    let n = root.components().count();
    Some(abs.components().skip(n).map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"))
}

/// Two root-relative paths name the same entry (case-insensitive only on Windows, like `is_inside`).
pub fn rel_eq(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.to_lowercase() == b.to_lowercase()
    } else {
        a == b
    }
}

/// Workspace root: `$WORKSPACES_ROOT`, else the nearest ancestor of `cwd` that contains `.gitmodules`.
pub fn find_root(env_root: Option<&str>, cwd: &Path) -> Result<PathBuf, String> {
    if let Some(r) = env_root.filter(|r| !r.is_empty()) {
        let p = Path::new(r);
        if !p.is_dir() {
            return Err(format!("WORKSPACES_ROOT is not a directory: {r}"));
        }
        return realpath(p).map_err(|e| e.to_string());
    }
    let mut dir = lexical_resolve(Path::new("."), &cwd.to_string_lossy());
    loop {
        if dir.join(".gitmodules").exists() {
            return realpath(&dir).map_err(|e| e.to_string());
        }
        match dir.parent() {
            Some(p) if p != dir => dir = p.to_path_buf(),
            _ => break,
        }
    }
    Err("Workspace root not found: set WORKSPACES_ROOT or run inside a repo with .gitmodules".to_string())
}

/// Resolve `input` (relative to `root`, or absolute) and make sure the real location (symlinks and junctions
/// resolved) stays inside `root`. Returns the lexical absolute path.
pub fn resolve_in_root(root: &Path, input: &str) -> Result<PathBuf, String> {
    if input.is_empty() {
        return Err("Path must be a non-empty string".to_string());
    }
    if input.contains('\0') {
        return Err("Path contains NUL byte".to_string());
    }
    let real_root = realpath(root).map_err(|e| e.to_string())?;
    let abs = lexical_resolve(root, input);
    if !is_inside(&lexical_resolve(Path::new("."), &root.to_string_lossy()), &abs) && !is_inside(&real_root, &abs) {
        return Err(format!("Path is outside the workspace root: {input}"));
    }
    // realpath of the deepest existing ancestor (the target may not exist yet)
    // Climb only while NOTHING exists there, not even a link: `exists()` follows links, so a dangling link would be
    // skipped and its parent (inside the root) would vouch for it.
    let mut probe = abs.clone();
    while probe.symlink_metadata().is_err() {
        match probe.parent() {
            Some(p) if p != probe => probe = p.to_path_buf(),
            _ => break,
        }
    }
    // A link that does not resolve (dangling) cannot be proven to stay inside the root: refuse it.
    let real = realpath(&probe).map_err(|_| format!("Path is outside the workspace root (unresolvable link): {input}"))?;
    if !is_inside(&real_root, &real) {
        return Err(format!("Path is outside the workspace root (symlink): {input}"));
    }
    Ok(abs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rel_in_root_is_relative_and_ignores_case_only_on_windows() {
        let root = if cfg!(windows) { PathBuf::from(r"D:\Workspaces") } else { PathBuf::from("/ws") };
        let sep = if cfg!(windows) { r"\" } else { "/" };
        let abs = PathBuf::from(format!("{}{sep}node{sep}apps{sep}x", root.display()));
        assert_eq!(rel_in_root(&root, &abs).as_deref(), Some("node/apps/x"));
        assert_eq!(rel_in_root(&root, &root).as_deref(), Some(""));
        assert_eq!(rel_in_root(&root, &PathBuf::from(format!("{}-evil{sep}x", root.display()))), None);
        if cfg!(windows) {
            assert_eq!(rel_in_root(&root, Path::new(r"d:\workspaces\Node\x")).as_deref(), Some("Node/x"));
            assert!(rel_eq("Node/X", "node/x"));
        } else {
            assert!(!rel_eq("Node/X", "node/x"));
        }
    }

    struct Fx {
        _base: tempfile::TempDir,
        root: PathBuf,
        outside: PathBuf,
    }
    fn fx() -> Fx {
        let base = tempfile::tempdir().unwrap();
        let root = simplify(std::fs::canonicalize(base.path()).unwrap()).join("root");
        let outside = simplify(std::fs::canonicalize(base.path()).unwrap()).join("outside");
        std::fs::create_dir_all(root.join("go/apps/svc")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "x").unwrap();
        Fx { _base: base, root, outside }
    }

    #[test]
    fn accepts_relative_and_absolute_inside_root() {
        let f = fx();
        assert_eq!(resolve_in_root(&f.root, "go/apps/svc").unwrap(), f.root.join("go").join("apps").join("svc"));
        assert_eq!(resolve_in_root(&f.root, &f.root.join("go").to_string_lossy()).unwrap(), f.root.join("go"));
    }

    #[test]
    fn rejects_parent_traversal_and_outside_absolute() {
        let f = fx();
        for bad in ["../outside", "go/../../outside"] {
            assert!(resolve_in_root(&f.root, bad).unwrap_err().to_lowercase().contains("outside"), "{bad}");
        }
        assert!(resolve_in_root(&f.root, &f.outside.to_string_lossy()).unwrap_err().to_lowercase().contains("outside"));
    }

    #[test]
    fn rejects_sibling_with_common_prefix() {
        let f = fx();
        let evil = PathBuf::from(format!("{}-evil", f.root.display()));
        std::fs::create_dir_all(&evil).unwrap();
        assert!(resolve_in_root(&f.root, &evil.to_string_lossy()).is_err());
    }

    #[test]
    fn rejects_nul_and_empty() {
        let f = fx();
        assert!(resolve_in_root(&f.root, "a\0b").is_err());
        assert!(resolve_in_root(&f.root, "").is_err());
    }

    /// Make `link` point at `target`: a symlink on Unix, a junction on Windows (needs no privileges). Failing to make it
    /// is a test failure: a silent skip would let a regression in link detection go unnoticed.
    fn make_link(link: &Path, target: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).expect("create symlink");
        #[cfg(windows)]
        {
            let ok = std::process::Command::new("cmd")
                .args(["/d", "/c", "mklink", "/J", &link.to_string_lossy(), &target.to_string_lossy()])
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            assert!(ok, "could not create a junction at {}", link.display());
        }
    }

    #[test]
    fn rejects_a_link_that_escapes_the_root() {
        let f = fx();
        make_link(&f.root.join("link"), &f.outside);
        assert!(resolve_in_root(&f.root, "link").unwrap_err().to_lowercase().contains("outside"));
        assert!(resolve_in_root(&f.root, "link/secret.txt").unwrap_err().to_lowercase().contains("outside"));
    }

    /// A link whose target does not exist cannot be resolved, so it must be refused instead of being vouched for by
    /// its parent directory. (Unix symlinks can dangle; a Windows junction to a missing directory cannot be created.)
    #[cfg(unix)]
    #[test]
    fn rejects_a_dangling_link_pointing_outside() {
        let f = fx();
        make_link(&f.root.join("dangling"), &f.outside.join("does-not-exist"));
        assert!(resolve_in_root(&f.root, "dangling").is_err());
    }

    /// On Unix a backslash is an ordinary character in a file name: `ws\evil` is not `ws/evil`.
    #[cfg(unix)]
    #[test]
    fn a_backslash_is_not_a_separator_on_unix() {
        let f = fx();
        let evil = PathBuf::from(format!("{}\\evil", f.root.display()));
        std::fs::create_dir_all(&evil).unwrap();
        assert!(resolve_in_root(&f.root, &evil.to_string_lossy()).is_err());
        assert!(!is_inside(&f.root, &evil));
    }


    #[test]
    fn find_root_uses_env_then_walks_up() {
        let f = fx();
        let ws = f.root.join("ws");
        std::fs::create_dir_all(ws.join("a/b")).unwrap();
        std::fs::write(ws.join(".gitmodules"), "").unwrap();
        assert_eq!(find_root(Some(&ws.to_string_lossy()), &f.root).unwrap(), realpath(&ws).unwrap());
        assert_eq!(find_root(None, &ws.join("a/b")).unwrap(), realpath(&ws).unwrap());
        assert!(find_root(None, &f.outside).unwrap_err().to_lowercase().contains("root"));
        assert!(find_root(Some(&f.root.join("nope").to_string_lossy()), &f.root).is_err());
    }
}
