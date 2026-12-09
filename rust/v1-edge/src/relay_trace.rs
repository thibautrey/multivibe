//! Opt-in capture of the ChatGPT backend traffic the relay forwards.
//!
//! The relay is a pass-through, so the only way to learn the shapes a real
//! client sends to `chatgpt.com` is to record them at the point they pass
//! through. Capture is off unless `RELAY_TRACE_DIR` names a directory, writes
//! one JSONL file per UTC day, and never contains credentials: sensitive header
//! values are replaced, the authorization scheme is kept because it is part of
//! the shape, and the body is truncated at a configurable ceiling.

use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

/// Bodies are cut here unless `RELAY_TRACE_MAX_BODY_BYTES` says otherwise.
pub const DEFAULT_MAX_BODY_BYTES: usize = 64 * 1024;

/// Header values that identify the caller or grant access. The name stays in
/// the record so the shape is visible; the value never does.
const SENSITIVE_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "api-key",
    "cf-access-client-id",
    "cf-access-client-secret",
    "x-multivibe-internal-token",
    "chatgpt-account-id",
];

const REDACTED: &str = "<redacted>";

fn is_sensitive(name: &str) -> bool {
    SENSITIVE_HEADERS.contains(&name)
}

/// A body value as it is worth recording: parsed JSON when the caller sent
/// JSON, otherwise a string with the same bytes in a readable form.
pub fn body_value(body: &[u8], max_bytes: usize) -> (Value, bool) {
    if body.is_empty() {
        return (Value::Null, false);
    }
    if body.len() <= max_bytes
        && let Ok(value) = serde_json::from_slice::<Value>(body)
    {
        return (value, false);
    }
    let cut = body.len().min(max_bytes);
    let text = String::from_utf8_lossy(&body[..cut]).into_owned();
    (Value::String(text), cut < body.len())
}

/// Headers as a JSON object. Order is irrelevant; presence and values are what
/// a format review needs, minus the credentials.
pub fn headers_value<'a>(headers: impl Iterator<Item = (&'a str, &'a str)>) -> Value {
    let mut object = Map::new();
    for (name, value) in headers {
        let name = name.to_ascii_lowercase();
        let value = if is_sensitive(&name) {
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

/// One relayed request.
#[derive(Default)]
pub struct Entry {
    pub method: String,
    pub path: String,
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
            "status": self.status,
            "durationMs": self.duration_ms,
            "requestHeaders": self.request_headers,
            "requestBody": self.request_body,
            "requestBodyBytes": self.request_body_bytes,
            "requestBodyTruncated": self.request_body_truncated,
        })
    }
}

fn path_for(dir: &Path, now: chrono::DateTime<chrono::Utc>) -> PathBuf {
    dir.join(format!("relay-{}.jsonl", now.format("%Y-%m-%d")))
}

/// Append one entry. Called from a spawned task so a slow disk never delays the
/// relayed response; a failure drops the entry instead of failing the request.
pub async fn append(dir: &Path, entry: Value) {
    let path = path_for(dir, chrono::Utc::now());
    if tokio::fs::create_dir_all(dir).await.is_err() {
        return;
    }
    let opened = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .await;
    let Ok(mut file) = opened else {
        return;
    };
    let _ = tokio::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600))
        .await;
    let mut line = serde_json::to_vec(&entry).unwrap_or_default();
    line.push(b'\n');
    let _ = file.write_all(&line).await;
}

/// Record now. Tests await this directly; the relay spawns it.
pub async fn record(dir: &Path, entry: Entry) {
    append(dir, entry.into_value()).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn credentials_never_reach_the_record() {
        let headers = vec![
            ("Authorization", "Bearer sk-secret-token"),
            ("Cookie", "__Secure-next-auth.session-token=abc"),
            ("ChatGPT-Account-Id", "account-123"),
            ("Content-Type", "application/json"),
            ("User-Agent", "ChatGPT/1.2025.1"),
        ];
        let value = headers_value(headers.into_iter());
        assert_eq!(value["authorization"], "Bearer <redacted>");
        assert_eq!(value["cookie"], REDACTED);
        assert_eq!(value["chatgpt-account-id"], REDACTED);
        assert_eq!(value["content-type"], "application/json");
        assert_eq!(value["user-agent"], "ChatGPT/1.2025.1");
        assert!(!value.to_string().contains("sk-secret-token"));
    }

    #[test]
    fn json_bodies_are_recorded_as_json_and_cut_at_the_ceiling() {
        let body = br#"{"model":"gpt-5","messages":[]}"#;
        let (value, truncated) = body_value(body, 4096);
        assert_eq!(value["model"], "gpt-5");
        assert!(!truncated);

        let (value, truncated) = body_value(body, 10);
        assert!(truncated);
        assert!(value.as_str().is_some_and(|text| text.len() <= 10));
    }

    #[tokio::test]
    async fn recording_writes_one_private_daily_file() {
        let dir = std::env::temp_dir().join(format!(
            "relay-trace-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        record(
            &dir,
            Entry {
                method: "POST".to_owned(),
                path: "/backend-api/conversation/init".to_owned(),
                status: 200,
                duration_ms: 12,
                request_headers: headers_value(
                    [("authorization", "Bearer secret")].into_iter(),
                ),
                request_body: json!({"model": "gpt-5"}),
                request_body_bytes: 16,
                request_body_truncated: false,
            },
        )
        .await;

        let path = path_for(&dir, chrono::Utc::now());
        let contents = tokio::fs::read_to_string(&path).await.unwrap();
        let line: Value = serde_json::from_str(contents.lines().next().unwrap()).unwrap();
        assert_eq!(line["method"], "POST");
        assert_eq!(line["path"], "/backend-api/conversation/init");
        assert_eq!(line["requestHeaders"]["authorization"], "Bearer <redacted>");
        assert!(!contents.contains("Bearer secret"));

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
