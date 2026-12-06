//! `get_capacity`: read and validate this machine's llm-bench `capacity.json` (schema v1) and return its
//! recommendations (port of `src/tools/get-capacity.ts`). Shared contract S1: ignore unknown fields, reject an unknown major.
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Schema v1 copied from llm-bench; the TypeScript server embeds the same file (`schema/capacity.schema.json`).
const SCHEMA: &str = include_str!("../../../schema/capacity.schema.json");
pub const SUPPORTED_MAJOR: u64 = 1;

pub fn default_capacity_file() -> PathBuf {
    if let Some(p) = std::env::var_os("LLM_BENCH_CAPACITY").filter(|p| !p.is_empty()) {
        return PathBuf::from(p);
    }
    // Same order as Node's os.homedir(): USERPROFILE on Windows (HOME may point elsewhere under Git Bash).
    let (first, second) = if cfg!(windows) { ("USERPROFILE", "HOME") } else { ("HOME", "USERPROFILE") };
    let home = std::env::var_os(first).filter(|h| !h.is_empty()).or_else(|| std::env::var_os(second).filter(|h| !h.is_empty())).unwrap_or_default();
    PathBuf::from(home).join(".llm-bench").join("capacity.json")
}

fn error(code: &str, message: String, details: Option<Vec<String>>) -> Value {
    let mut e = Map::new();
    e.insert("code".into(), json!(code));
    e.insert("message".into(), json!(message));
    if let Some(d) = details {
        e.insert("details".into(), json!(d));
    }
    json!({ "ok": false, "error": Value::Object(e) })
}

fn validator() -> &'static jsonschema::Validator {
    static V: OnceLock<jsonschema::Validator> = OnceLock::new();
    V.get_or_init(|| {
        let schema: Value = serde_json::from_str(SCHEMA).expect("embedded capacity schema is valid JSON");
        jsonschema::options().with_draft(jsonschema::Draft::Draft202012).should_validate_formats(true).build(&schema).expect("embedded capacity schema compiles")
    })
}

fn is_semver(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// None when valid; otherwise the `{ ok:false, error }` payload.
pub fn validate_capacity(data: &Value) -> Option<Value> {
    let Some(obj) = data.as_object() else { return Some(error("SCHEMA_INVALID", "capacity.json must be a JSON object".into(), None)) };
    let v = obj.get("schemaVersion").and_then(Value::as_str).filter(|v| is_semver(v));
    let Some(v) = v else { return Some(error("SCHEMA_INVALID", "schemaVersion must be a semver string".into(), None)) };
    let major: u64 = v.split('.').next().and_then(|m| m.parse().ok()).unwrap_or(0);
    if major != SUPPORTED_MAJOR {
        return Some(error("UNSUPPORTED_VERSION", format!("Unsupported schemaVersion {v}; this reader supports major {SUPPORTED_MAJOR}"), None));
    }
    let details: Vec<String> = validator()
        .iter_errors(data)
        .map(|e| {
            let p = e.instance_path().to_string();
            format!("{} {}", if p.is_empty() { "/" } else { &p }, e)
        })
        .collect();
    if details.is_empty() {
        None
    } else {
        Some(error("SCHEMA_INVALID", "capacity.json does not match schema v1".into(), Some(details)))
    }
}

pub fn get_capacity(file: Option<&Path>) -> Value {
    let file = file.map(Path::to_path_buf).unwrap_or_else(default_capacity_file);
    let shown = file.to_string_lossy().into_owned();
    let bytes = match std::fs::read(&file) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return error("NOT_FOUND", format!("capacity.json not found: {shown}"), None),
        Err(e) => return error("UNREADABLE", format!("Cannot read {shown}: {e}"), None),
    };
    let text = String::from_utf8_lossy(&bytes);
    let data: Value = match serde_json::from_str(text.trim_start_matches('\u{feff}')) {
        Ok(v) => v,
        Err(e) => return error("INVALID_JSON", format!("Invalid JSON in {shown}: {e}"), None),
    };
    if let Some(err) = validate_capacity(&data) {
        return err;
    }
    let d = &data;
    let pa = &d["recommendations"]["parallelAgents"];
    let models: Vec<Value> = d["recommendations"]["models"].as_array().into_iter().flatten().map(|m| json!({ "model": m["model"], "quant": m["quant"], "reason": m["reason"] })).collect();
    json!({
        "ok": true,
        "file": shown,
        "schemaVersion": d["schemaVersion"],
        "generatedAt": d["generatedAt"],
        "machine": d["machine"],
        "runtime": d["runtime"],
        "results": d["results"],
        "recommendations": {
            "parallelAgents": {
                "safe": pa["safe"], "max": pa["max"], "availableRamBytes": pa["availableRamBytes"],
                "agentRssBytes": pa["agentRssBytes"], "basis": pa["basis"],
            },
            "models": models,
            "notes": d["recommendations"]["notes"],
        },
    })
}
