//! Bounded tool responses (port of `src/limits.ts`).
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

/// Upper bound for one tool response, serialized with 2-space indentation like the TypeScript server.
pub const MAX_RESPONSE_BYTES: usize = 64 * 1024;
/// Lists longer than this are cut and reported in `limits.omitted`.
pub const MAX_ITEMS: usize = 50;
const RESERVE: usize = 1024;
const MARK: &str = "\n...[truncated]...";

#[derive(Debug, Default, Clone)]
pub struct Limits {
    pub truncated: bool,
    pub timed_out: Vec<String>,
    pub omitted: BTreeMap<String, u64>,
}

impl Limits {
    pub fn new() -> Self {
        Self::default()
    }
    fn is_clean(&self) -> bool {
        !self.truncated && self.timed_out.is_empty() && self.omitted.is_empty()
    }
    fn to_json(&self) -> Value {
        let omitted: Map<String, Value> = self.omitted.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
        json!({ "truncated": self.truncated, "timedOut": self.timed_out, "omitted": omitted })
    }
}

fn size(v: &Value) -> usize {
    serde_json::to_string_pretty(v).map(|s| s.len()).unwrap_or(usize::MAX)
}

/// Keep the first MAX_ITEMS items; record what was left out under `key`.
pub fn cap_list<T>(mut items: Vec<T>, key: &str, limits: &mut Limits) -> Vec<T> {
    if items.len() <= MAX_ITEMS {
        return items;
    }
    *limits.omitted.entry(key.to_string()).or_insert(0) += (items.len() - MAX_ITEMS) as u64;
    items.truncate(MAX_ITEMS);
    items
}

/// Length of the longest string anywhere in `v`.
fn longest_string(v: &Value) -> usize {
    match v {
        Value::String(s) => s.len(),
        Value::Array(a) => a.iter().map(longest_string).max().unwrap_or(0),
        Value::Object(m) => m.values().map(longest_string).max().unwrap_or(0),
        _ => 0,
    }
}

/// Shorten the FIRST string of exactly `len` bytes found in `v` (depth-first) to `keep` bytes plus a marker.
/// Returns whether one was shortened.
fn shorten_first(v: &mut Value, len: usize, keep: usize) -> bool {
    match v {
        Value::String(s) if s.len() == len => {
            let mut cut = keep.min(s.len());
            while !s.is_char_boundary(cut) {
                cut -= 1;
            }
            s.truncate(cut);
            s.push_str(MARK);
            true
        }
        Value::Array(a) => a.iter_mut().any(|x| shorten_first(x, len, keep)),
        Value::Object(m) => m.values_mut().any(|x| shorten_first(x, len, keep)),
        _ => false,
    }
}

/// Cut the longest string value until the whole payload fits `budget` bytes. Returns whether it fits.
fn shrink_strings(obj: &mut Value, budget: usize) -> bool {
    for _ in 0..200 {
        let now = size(obj);
        if now <= budget {
            return true;
        }
        let best = longest_string(obj);
        if best <= MARK.len() + 64 {
            return false; // only short strings left: cutting them further cannot help
        }
        let keep = best.saturating_sub(now - budget + 1024).max(64);
        if !shorten_first(obj, best, keep) {
            return false;
        }
    }
    size(obj) <= budget
}

/// Make a tool payload safe to send. A clean payload that fits is returned as-is (no new fields). Otherwise
/// arrays become `{ "items": [...], "limits": {...} }` and objects get a `limits` field.
pub fn fit_response(payload: Value, limits: &mut Limits) -> Value {
    if limits.is_clean() && size(&payload) <= MAX_RESPONSE_BYTES {
        return payload;
    }
    // Keep the `limits` block itself small (a long list of timed-out paths must not break the bound), then reserve its
    // real size.
    if limits.timed_out.len() > MAX_ITEMS {
        let extra = limits.timed_out.len() - MAX_ITEMS;
        limits.timed_out.truncate(MAX_ITEMS);
        *limits.omitted.entry("timedOut".to_string()).or_insert(0) += extra as u64;
    }
    let reserve = size(&limits.to_json()) + RESERVE;
    let budget = MAX_RESPONSE_BYTES.saturating_sub(reserve);
    match payload {
        Value::Array(mut items) => {
            let total = items.len();
            while !items.is_empty() && size(&json!({ "items": items })) > budget {
                let keep = ((items.len() as f64 * 0.8) as usize).saturating_sub(1);
                items.truncate(keep);
            }
            if items.len() < total {
                *limits.omitted.entry("items".to_string()).or_insert(0) += (total - items.len()) as u64;
                limits.truncated = true;
            }
            json!({ "items": items, "limits": limits.to_json() })
        }
        Value::Object(map) => {
            let mut obj = Value::Object(map);
            if size(&obj) > budget {
                limits.truncated = true;
                if !shrink_strings(&mut obj, budget) {
                    // Many medium strings or a huge nested list: no single value to cut. Say so rather than exceed the bound.
                    obj = json!({ "error": format!("response exceeded the {} byte limit and could not be shortened", MAX_RESPONSE_BYTES) });
                }
            }
            if let Value::Object(m) = &mut obj {
                m.insert("limits".to_string(), limits.to_json());
            }
            obj
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cap_list_keeps_max_items_and_reports_omitted() {
        let mut l = Limits::new();
        let kept = cap_list((0..120).collect::<Vec<_>>(), "items", &mut l);
        assert_eq!(kept.len(), MAX_ITEMS);
        assert_eq!(l.omitted["items"], (120 - MAX_ITEMS) as u64);
    }

    #[test]
    fn cap_list_leaves_short_lists_alone() {
        let mut l = Limits::new();
        assert_eq!(cap_list(vec![1, 2, 3], "items", &mut l), vec![1, 2, 3]);
        assert!(l.omitted.is_empty());
    }

    #[test]
    fn clean_small_payloads_are_unchanged() {
        let p = json!({ "a": 1, "b": "x" });
        assert_eq!(fit_response(p.clone(), &mut Limits::new()), p);
        let a = json!([{ "p": 1 }]);
        assert_eq!(fit_response(a.clone(), &mut Limits::new()), a);
    }

    #[test]
    fn oversized_object_fits_and_is_flagged() {
        let p = json!({ "ok": true, "output": "x".repeat(1_000_000), "tail": "y".repeat(10) });
        let out = fit_response(p, &mut Limits::new());
        assert!(size(&out) <= MAX_RESPONSE_BYTES);
        assert_eq!(out["limits"]["truncated"], json!(true));
        assert_eq!(out["ok"], json!(true));
    }

    #[test]
    fn oversized_array_is_wrapped_and_fits() {
        let rows: Vec<Value> = (0..30).map(|i| json!({ "path": format!("p{i}"), "blob": "z".repeat(5000) })).collect();
        let out = fit_response(Value::Array(rows), &mut Limits::new());
        assert!(size(&out) <= MAX_RESPONSE_BYTES);
        assert_eq!(out["limits"]["truncated"], json!(true));
        let n = out["items"].as_array().unwrap().len();
        assert!(n < 30);
        assert_eq!(out["limits"]["omitted"]["items"], json!(30 - n));
    }

    #[test]
    fn timed_out_entries_surface_even_for_small_payloads() {
        let mut l = Limits::new();
        l.timed_out.push("mods/m1".into());
        let out = fit_response(json!([{ "path": "mods/m1" }]), &mut l);
        assert_eq!(out["limits"]["timedOut"], json!(["mods/m1"]));
        assert_eq!(out["items"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn multibyte_text_is_cut_on_a_char_boundary() {
        let p = json!({ "output": "ü".repeat(200_000) });
        let out = fit_response(p, &mut Limits::new());
        assert!(size(&out) <= MAX_RESPONSE_BYTES);
    }
}

#[cfg(test)]
mod bound_tests {
    use super::*;

    #[test]
    fn a_long_timed_out_list_cannot_break_the_bound() {
        let mut l = Limits::new();
        l.timed_out = (0..400).map(|i| format!("mods/some/long/submodule/path/number/{i}")).collect();
        let out = fit_response(json!({ "output": "x".repeat(200_000) }), &mut l);
        assert!(size(&out) <= MAX_RESPONSE_BYTES, "size {}", size(&out));
        assert_eq!(out["limits"]["timedOut"].as_array().unwrap().len(), MAX_ITEMS);
        assert_eq!(out["limits"]["omitted"]["timedOut"], json!(400 - MAX_ITEMS));
    }

    #[test]
    fn many_medium_strings_still_respect_the_bound() {
        let rows: Vec<Value> = (0..2000).map(|i| json!(format!("{i}-{}", "m".repeat(60)))).collect();
        let out = fit_response(json!({ "rows": rows }), &mut Limits::new());
        assert!(size(&out) <= MAX_RESPONSE_BYTES, "size {}", size(&out));
        assert_eq!(out["limits"]["truncated"], json!(true));
    }
}
