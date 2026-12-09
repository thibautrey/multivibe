//! Opt-in capture of the ChatGPT backend traffic the relay forwards.
//!
//! The relay is a pass-through, so the only way to learn the shapes a real
//! client sends to `chatgpt.com` is to record them at the point they pass
//! through. Capture is off unless `RELAY_TRACE_DIR` names a directory, writes
//! one JSONL file per UTC day, and keeps credentials out of every channel:
//! header values, query parameter values and sensitive JSON fields are replaced
//! before anything reaches the disk.
//!
//! Writes go through one bounded queue owned by a single writer task, so a slow
//! disk can never fan out into thousands of blocking tasks, and two entries can
//! never interleave inside a line.

use serde_json::{Map, Value, json};
use std::io::Write as _;
use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, mpsc};

/// Bodies are cut here unless `RELAY_TRACE_MAX_BODY_BYTES` says otherwise.
pub const DEFAULT_MAX_BODY_BYTES: usize = 64 * 1024;

/// JSON is only parsed below this size, whatever the retention ceiling is: a
/// misconfigured ceiling must not let one relayed request pin a worker while it
/// deserializes a multi-megabyte body.
const MAX_JSON_PARSE_BYTES: usize = 256 * 1024;

/// Entries waiting for the writer. A full queue drops the new entry; capture is
/// diagnostic and must never apply backpressure to the relay.
const QUEUE_DEPTH: usize = 1024;

const REDACTED: &str = "<redacted>";

/// Field and parameter names whose value grants access rather than describing a
/// request. Matched as substrings so `access_token`, `client_secret` and
/// `x-openai-attestation` are all covered.
const SENSITIVE_NEEDLES: &[&str] = &[
    "authorization",
    "cookie",
    "token",
    "secret",
    "password",
    "credential",
    "signature",
    "assertion",
    "proof",
    "attestation",
    "sentinel",
    "account-id",
    "api-key",
];

fn sensitive_name(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    SENSITIVE_NEEDLES
        .iter()
        .any(|needle| name.contains(needle))
}

/// A body value worth recording: JSON with sensitive fields blanked, or text
/// with sensitive `key=value` pairs blanked, cut at `max_bytes`.
pub fn body_value(body: &[u8], max_bytes: usize) -> (Value, bool) {
    if body.is_empty() {
        return (Value::Null, false);
    }
    let parse_limit = max_bytes.min(MAX_JSON_PARSE_BYTES);
    if body.len() <= parse_limit
        && let Ok(mut value) = serde_json::from_slice::<Value>(body)
    {
        redact_json(&mut value);
        return (value, false);
    }
    let cut = body.len().min(max_bytes);
    let text = redact_pairs(&String::from_utf8_lossy(&body[..cut]));
    (Value::String(text), cut < body.len())
}

fn redact_json(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, entry) in map.iter_mut() {
                if sensitive_name(key) {
                    *entry = Value::String(REDACTED.to_owned());
                } else {
                    redact_json(entry);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(redact_json),
        _ => {}
    }
}

/// Form-encoded or query-style text: keep the keys, drop sensitive values.
fn redact_pairs(text: &str) -> String {
    let mut changed = false;
    let pairs: Vec<String> = text
        .split('&')
        .map(|pair| {
            let Some((key, _)) = pair.split_once('=') else {
                return pair.to_owned();
            };
            if sensitive_name(key) {
                changed = true;
                format!("{key}={REDACTED}")
            } else {
                pair.to_owned()
            }
        })
        .collect();
    if changed {
        return pairs.join("&");
    }
    text.to_owned()
}

/// Headers as a JSON object. Presence and values are what a format review
/// needs, minus anything that grants access.
pub fn headers_value<'a>(headers: impl Iterator<Item = (&'a str, &'a str)>) -> Value {
    let mut object = Map::new();
    for (name, value) in headers {
        let name = name.to_ascii_lowercase();
        let value = if sensitive_name(&name) {
            // Keep `Bearer` or `Basic` so the authentication shape survives
            // redaction; drop the credential itself.
            match value.split_once(' ') {
                Some((scheme, _)) if name == "authorization" && !scheme.is_empty() => {
                    format!("{scheme} {REDACTED}")
                }
                _ => REDACTED.to_owned(),
            }
        } else {
            value.to_owned()
        };
        object.insert(name, Value::String(value));
    }
    Value::Object(object)
}

/// Parameter names only: the shape of a query is which keys were sent, never
/// their values, which some clients use for tokens.
pub fn query_keys(query: Option<&str>) -> Vec<String> {
    let Some(query) = query else {
        return Vec::new();
    };
    let mut keys: Vec<String> = query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| pair.split('=').next().unwrap_or(pair).to_owned())
        .collect();
    keys.sort();
    keys.dedup();
    keys
}

/// One relayed request.
#[derive(Default)]
pub struct Entry {
    pub method: String,
    pub path: String,
    pub query_keys: Vec<String>,
    pub status: u16,
    pub duration_ms: u64,
    pub request_headers: Value,
    pub request_body: Value,
    pub request_body_bytes: usize,
    pub request_body_truncated: bool,
}

impl Entry {
    fn into_value(self) -> Value {
        json!({
            "at": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "method": self.method,
            "path": self.path,
            "queryKeys": self.query_keys,
            "status": self.status,
            "durationMs": self.duration_ms,
            "requestHeaders": self.request_headers,
            "requestBody": self.request_body,
            "requestBodyBytes": self.request_body_bytes,
            "requestBodyTruncated": self.request_body_truncated,
        })
    }
}

/// One writer thread per capture directory, shared by every request in the
/// process. A thread rather than a tokio task so the queue survives a runtime
/// restart, and so a slow disk parks this thread only.
static WRITERS: OnceLock<Mutex<HashMap<PathBuf, mpsc::SyncSender<Value>>>> = OnceLock::new();

fn sender_for(dir: &Path) -> Option<mpsc::SyncSender<Value>> {
    let mut writers = WRITERS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .ok()?;
    if let Some(sender) = writers.get(dir) {
        return Some(sender.clone());
    }
    let (sender, receiver) = mpsc::sync_channel::<Value>(QUEUE_DEPTH);
    let owned = dir.to_path_buf();
    std::thread::Builder::new()
        .name("relay-trace".to_owned())
        .spawn(move || {
            while let Ok(entry) = receiver.recv() {
                append(&owned, &entry);
            }
        })
        .ok()?;
    writers.insert(dir.to_path_buf(), sender.clone());
    Some(sender)
}

/// Queue one entry. Never waits: a slow disk or a full queue drops the entry
/// instead of delaying the relayed response.
pub fn record(dir: &Path, entry: Entry) {
    if let Some(sender) = sender_for(dir) {
        let _ = sender.try_send(entry.into_value());
    }
}

fn path_for(dir: &Path, now: chrono::DateTime<chrono::Utc>) -> PathBuf {
    dir.join(format!("relay-{}.jsonl", now.format("%Y-%m-%d")))
}

fn append(dir: &Path, entry: &Value) {
    if std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .is_err()
    {
        return;
    }
    // An older capture directory may predate this mode; tighten it when we can.
    let _ = std::fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700));
    let path = path_for(dir, chrono::Utc::now());
    // `mode` applies at creation, so the file is never briefly world-readable.
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(&path)
    else {
        return;
    };
    let mut line = serde_json::to_vec(entry).unwrap_or_default();
    line.push(b'\n');
    let _ = file.write_all(&line);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt as _;

    fn unique_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "relay-trace-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    async fn wait_for_entry(dir: &Path) -> (String, Value) {
        for _ in 0..500 {
            if let Ok(entries) = std::fs::read_dir(dir)
                && let Some(Ok(entry)) = entries.into_iter().next()
                && let Ok(contents) = std::fs::read_to_string(entry.path())
                && contents.ends_with('\n')
            {
                let parsed = serde_json::from_str(contents.lines().next().unwrap()).unwrap();
                return (contents, parsed);
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("no relay trace entry was written");
    }

    #[test]
    fn credentials_never_reach_the_record() {
        let headers = vec![
            ("Authorization", "Bearer sk-secret-token"),
            ("Cookie", "__Secure-next-auth.session-token=abc"),
            ("ChatGPT-Account-Id", "account-123"),
            ("X-Api-Key", "key-123"),
            ("CF-Access-Client-Secret", "cfast_123"),
            ("Access-Token", "at-123"),
            ("Proof-Token", "proof-123"),
            ("X-Openai-Attestation", "attest-123"),
            ("X-Openai-Sentinel", "sentinel-123"),
            ("Content-Type", "application/json"),
            ("User-Agent", "ChatGPT/1.2025.1"),
        ];
        let value = headers_value(headers.into_iter());
        assert_eq!(value["authorization"], "Bearer <redacted>");
        for name in [
            "cookie",
            "chatgpt-account-id",
            "x-api-key",
            "cf-access-client-secret",
            "access-token",
            "proof-token",
            "x-openai-attestation",
            "x-openai-sentinel",
        ] {
            assert_eq!(value[name], REDACTED, "{name}");
        }
        assert_eq!(value["content-type"], "application/json");
        assert_eq!(value["user-agent"], "ChatGPT/1.2025.1");
        let rendered = value.to_string();
        for secret in ["sk-secret-token", "key-123", "cfast_123", "attest-123"] {
            assert!(!rendered.contains(secret), "{secret}");
        }
    }

    #[test]
    fn json_bodies_blank_sensitive_fields_and_keep_the_shape() {
        let body = br#"{
            "model":"gpt-5",
            "messages":[{"role":"user","content":"hi"}],
            "access_token":"at-123",
            "session":{"refresh_token":"rt-123","id":"s1"},
            "client_secret":"cs-123"
        }"#;
        let (value, truncated) = body_value(body, 4096);
        assert!(!truncated);
        assert_eq!(value["model"], "gpt-5");
        assert_eq!(value["access_token"], REDACTED);
        assert_eq!(value["session"]["refresh_token"], REDACTED);
        // The key survives; only the value is blanked.
        assert_eq!(value["session"]["id"], "s1");
        assert_eq!(value["client_secret"], REDACTED);
        assert_eq!(value["messages"][0]["content"], "hi");
        assert!(!value.to_string().contains("rt-123"));
    }

    #[test]
    fn text_bodies_blank_sensitive_pairs() {
        let (value, truncated) = body_value(b"v=0&token=abc&audio=1", 4096);
        assert!(!truncated);
        assert_eq!(value.as_str().unwrap(), "v=0&token=<redacted>&audio=1");
    }

    #[test]
    fn bodies_are_cut_at_the_ceiling_and_flagged() {
        let body = br#"{"model":"gpt-5","messages":[]}"#;
        let (value, truncated) = body_value(body, 10);
        assert!(truncated);
        assert!(value.as_str().is_some_and(|text| text.len() <= 10));

        let (value, truncated) = body_value(body, 4096);
        assert_eq!(value["model"], "gpt-5");
        assert!(!truncated);
    }

    #[test]
    fn query_keys_are_recorded_without_values() {
        assert_eq!(
            query_keys(Some("token=abc&tenant=x&tenant=y")),
            vec!["tenant".to_owned(), "token".to_owned()]
        );
        assert!(query_keys(None).is_empty());
        assert!(query_keys(Some("")).is_empty());
    }

    #[tokio::test]
    async fn recording_writes_one_private_daily_file() {
        let dir = unique_dir("write");
        record(
            &dir,
            Entry {
                method: "POST".to_owned(),
                path: "/backend-api/conversation/init".to_owned(),
                query_keys: vec!["tenant".to_owned()],
                status: 200,
                duration_ms: 12,
                request_headers: headers_value([("authorization", "Bearer secret")].into_iter()),
                request_body: json!({"model": "gpt-5"}),
                request_body_bytes: 16,
                request_body_truncated: false,
            },
        );

        let (contents, line) = wait_for_entry(&dir).await;
        assert_eq!(line["method"], "POST");
        assert_eq!(line["path"], "/backend-api/conversation/init");
        assert_eq!(line["queryKeys"][0], "tenant");
        assert_eq!(line["requestHeaders"]["authorization"], "Bearer <redacted>");
        assert!(!contents.contains("Bearer secret"));

        let path = path_for(&dir, chrono::Utc::now());
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
