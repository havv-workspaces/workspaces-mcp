//! Runs the SAME allow/reject lists as the TypeScript test (`test/exec.test.ts`) against the Rust allowlist.
use serde_json::Value;
use workspaces_mcp::exec::assert_allowed;

fn fixture() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../test/fixtures/allowlist.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("json")
}

/// The fixture states how many cases it holds; a pruned or truncated file must not pass silently.
fn cases(key: &str) -> Vec<(String, Vec<String>)> {
    let v = fixture();
    let want = v["counts"][key].as_u64().expect("counts in fixture") as usize;
    assert_eq!(v[key].as_array().expect("array").len(), want, "fixture `{key}` does not match its declared count");
    assert!(want > 0);
    v[key]
        .as_array()
        .expect("array")
        .iter()
        .map(|p| {
            let cmd = p[0].as_str().unwrap().to_string();
            let args = p[1].as_array().unwrap().iter().map(|a| a.as_str().unwrap().to_string()).collect();
            (cmd, args)
        })
        .collect()
}

#[test]
fn every_allowed_case_is_allowed() {
    let list = cases("allowed");
    for (c, a) in list {
        assert!(assert_allowed(&c, &a).is_ok(), "should allow: {c} {a:?}");
    }
}

#[test]
fn every_rejected_case_is_rejected() {
    let list = cases("rejected");
    for (c, a) in list {
        let e = assert_allowed(&c, &a).expect_err(&format!("should reject: {c} {a:?}"));
        assert!(e.to_string().to_lowercase().contains("not allowed"), "{e}");
    }
}
