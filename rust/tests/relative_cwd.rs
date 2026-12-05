//! Own test binary on purpose: it changes the process working directory, which would race with other tests.
use std::path::Path;
use workspaces_mcp::paths::{find_root, realpath, simplify};

#[test]
fn a_relative_cwd_is_made_absolute_before_walking_up() {
    let base = tempfile::tempdir().unwrap();
    let ws = simplify(std::fs::canonicalize(base.path()).unwrap()).join("ws");
    std::fs::create_dir_all(ws.join("a/b")).unwrap();
    std::fs::write(ws.join(".gitmodules"), "").unwrap();
    std::env::set_current_dir(ws.join("a")).unwrap();
    // "b" is relative to the process cwd (ws/a); the walk must continue through the real ancestors up to ws.
    let found = find_root(None, Path::new("b")).expect("root found");
    assert_eq!(found, realpath(&ws).unwrap());
    // a leading ".." must resolve against the real cwd, not be dropped
    let up = find_root(None, Path::new("../a/b")).expect("root found through ..");
    assert_eq!(up, realpath(&ws).unwrap());
}
