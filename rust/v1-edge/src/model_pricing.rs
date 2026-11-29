//! Read the control plane's validated models.dev cache. No network requests or
//! per-request file reads on the inference path; keep the last valid snapshot.
//!
//! # Threading and refresh contract
//!
//! [`CACHE`] holds an `Arc<RwLock<Arc<Snapshot>>>` of the price table and a
//! single detached `std::thread` owns every reload:
//!
//! * the first [`lookup`] call reads the cache file synchronously once, so a
//!   cold process prices the first request, then publishes that snapshot and
//!   starts the refresher;
//! * the refresher wakes every [`REFRESH_INTERVAL`], reads and parses the file
//!   with `std::fs` outside every lock and swaps the `Arc` in place; a read,
//!   parse or version failure keeps the previous snapshot untouched;
//! * it only reloads when a caller requested prices since the last successful
//!   load, so an idle process never re-parses the catalog;
//! * [`lookup`] and [`version`] take the read lock only long enough to clone the
//!   `Arc`, so no lock, file IO or parse is held while pricing a request;
//! * [`version`] never triggers a load: it reports a version only once a
//!   snapshot exists, exactly like before.
use serde_json::Value;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex, OnceLock, RwLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

/// Largest catalog accepted from disk; anything bigger is ignored.
const MAX_CATALOG_BYTES: u64 = 96 * 1024 * 1024;
/// How often the refresher considers reloading the price table.
const REFRESH_INTERVAL: Duration = Duration::from_secs(30);

type Rates = (f64, f64, f64, f64);
const ORIGINS: &[&str] = &[
    "openai",
    "anthropic",
    "google",
    "deepseek",
    "xai",
    "mistral",
    "cohere",
    "groq",
    "cerebras",
    "perplexity",
    "zai",
    "z-ai",
    "moonshotai",
    "minimax",
];

fn rates(cost: &Value) -> Option<Rates> {
    let number = |key: &str| {
        cost.get(key)?
            .as_f64()
            .filter(|n| n.is_finite() && *n >= 0.0)
    };
    let input = number("input")?;
    Some((
        input,
        number("cache_read").unwrap_or(input),
        number("cache_write").unwrap_or(input),
        number("output")?,
    ))
}

fn prices(snapshot: &Value) -> Option<HashMap<String, Value>> {
    if snapshot["version"] != 2 {
        return None;
    }
    let mut result = HashMap::new();
    let mut bare = HashMap::new();
    for (provider, models) in snapshot["providers"].as_object()? {
        for model in models.as_array()? {
            let Some(id) = model["id"].as_str() else {
                continue;
            };
            let cost = &model["cost"];
            if rates(cost).is_none() {
                continue;
            }
            result.insert(format!("{provider}/{id}"), cost.clone());
            if ORIGINS.contains(&provider.as_str()) {
                bare.entry(id.to_owned())
                    .and_modify(|cost| *cost = None)
                    .or_insert(Some(cost.clone()));
            }
        }
    }
    if let Some(aliases) = snapshot["providerAliases"].as_object() {
        for (alias, provider) in aliases {
            let Some(provider) = provider.as_str() else {
                continue;
            };
            let Some(models) = snapshot["providers"][provider].as_array() else {
                continue;
            };
            for model in models {
                let Some(id) = model["id"].as_str() else {
                    continue;
                };
                if let Some(cost) = result.get(&format!("{provider}/{id}")).cloned() {
                    result.insert(format!("{alias}/{id}"), cost);
                }
            }
        }
    }
    for (id, cost) in bare {
        if let Some(cost) = cost {
            result.insert(id, cost);
        }
    }
    if result.is_empty() {
        None
    } else {
        Some(result)
    }
}

fn select(cost: &Value, input: u64) -> Option<Rates> {
    let mut selected = rates(cost)?;
    let mut threshold = 0;
    if let Some(tiers) = cost["tiers"].as_array() {
        for tier in tiers {
            let Some(size) = tier["tier"]["size"].as_u64() else {
                continue;
            };
            if tier["tier"]["type"] == "context" && input > size && size >= threshold {
                if let Some(rate) = rates(tier) {
                    selected = rate;
                    threshold = size;
                }
            }
        }
    }
    Some(selected)
}

/// Immutable price table derived from one successful cache read.
#[derive(Default)]
struct Snapshot {
    models: HashMap<String, Value>,
    fetched_at: Option<i64>,
}

static CACHE: OnceLock<RwLock<Arc<Snapshot>>> = OnceLock::new();
/// Requests priced since the last successful load; `0` means the refresher can
/// skip its tick.
static USES: AtomicU64 = AtomicU64::new(0);
/// Set once the refresher thread actually runs, so a failed spawn is retried.
static REFRESHING: AtomicBool = AtomicBool::new(false);
static REFRESH_START: Mutex<()> = Mutex::new(());

fn catalog_path() -> PathBuf {
    std::env::var_os("SDK_MODELS_DEV_CACHE_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("STORE_PATH").unwrap_or_else(|| "/data/accounts.json".into()))
                .with_file_name("models-dev-catalog.json")
        })
}

fn read_snapshot() -> Option<Snapshot> {
    read_snapshot_at(&catalog_path())
}

fn read_snapshot_at(path: &std::path::Path) -> Option<Snapshot> {
    if !std::fs::metadata(path).is_ok_and(|m| m.len() <= MAX_CATALOG_BYTES) {
        return None;
    }
    let snapshot: Value = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())?;
    Some(Snapshot {
        models: prices(&snapshot)?,
        fetched_at: snapshot["fetchedAt"].as_i64(),
    })
}

/// Current snapshot; the read lock is released before the caller uses it.
fn snapshot() -> Arc<Snapshot> {
    let cache = CACHE.get_or_init(|| {
        // One synchronous load keeps a cold process from pricing the first
        // request as unknown; the refresher takes over afterwards.
        RwLock::new(Arc::new(read_snapshot().unwrap_or_default()))
    });
    start_refresher();
    USES.fetch_add(1, Ordering::Relaxed);
    let snapshot = cache.read().unwrap_or_else(|poisoned| poisoned.into_inner());
    Arc::clone(&*snapshot)
}

fn start_refresher() {
    if REFRESHING.load(Ordering::Relaxed) {
        return;
    }
    let _guard = REFRESH_START.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if REFRESHING.load(Ordering::Relaxed) {
        return;
    }
    // Detached for the process lifetime: the price table is process-wide.
    if std::thread::Builder::new()
        .name("models-pricing-refresh".to_owned())
        .spawn(refresh_loop)
        .is_ok()
    {
        REFRESHING.store(true, Ordering::Relaxed);
    }
}

fn refresh_loop() {
    loop {
        std::thread::sleep(REFRESH_INTERVAL);
        if USES.load(Ordering::Relaxed) == 0 {
            continue;
        }
        let Some(cache) = CACHE.get() else {
            continue;
        };
        // A failed read keeps the previous prices rather than dropping them.
        let Some(snapshot) = read_snapshot() else {
            continue;
        };
        let mut slot = cache.write().unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Arc::new(snapshot);
        USES.store(0, Ordering::Relaxed);
    }
}

pub(super) fn version(model: &str) -> Option<String> {
    let snapshot = CACHE.get()?.read().ok()?;
    if !snapshot.models.contains_key(model) {
        return None;
    }
    let at = chrono::DateTime::from_timestamp_millis(snapshot.fetched_at?)?;
    Some(format!(
        "models.dev:{}",
        at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    ))
}

pub(super) fn lookup(model: &str, input: u64) -> Option<Rates> {
    let snapshot = snapshot();
    select(snapshot.models.get(model)?, input)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn shared_snapshot_keeps_context_tiers_and_provider_identity() {
        let sol = json!({"id":"gpt-6.1-sol","cost":{"input":2,"output":10,"cache_read":0.1,"cache_write":2.5,"tiers":[{"input":4,"output":15,"cache_read":0.2,"cache_write":5,"tier":{"type":"context","size":272000}}]}});
        let snapshot = json!({"version":2,"providerAliases":{"test-openai":"openai"},"providers":{"openai":[sol],"openrouter":[{"id":"gpt-6.1-sol","cost":{"input":99,"output":99}}]}});
        let prices = prices(&snapshot).unwrap();
        assert_eq!(
            select(&prices["gpt-6.1-sol"], 272000),
            Some((2.0, 0.1, 2.5, 10.0))
        );
        assert_eq!(
            select(&prices["openai/gpt-6.1-sol"], 272001),
            Some((4.0, 0.2, 5.0, 15.0))
        );
        assert_eq!(
            select(&prices["openrouter/gpt-6.1-sol"], 1),
            Some((99.0, 99.0, 99.0, 99.0))
        );
        assert_eq!(
            select(&prices["test-openai/gpt-6.1-sol"], 272001),
            Some((4.0, 0.2, 5.0, 15.0))
        );
        assert!(rates(&json!({"input":2})).is_none());
    }
    #[test]
    fn snapshot_load_derives_prices_and_fetch_time() {
        let temp = std::env::temp_dir().join(format!("models-dev-pricing-{}-{:?}.json", std::process::id(), std::thread::current().id()));
        std::fs::write(&temp, r#"{"version":2,"fetchedAt":1700000000000,"providers":{"openai":[{"id":"m","cost":{"input":1,"output":2}}]}}"#).unwrap();
        let snapshot = read_snapshot_at(&temp).unwrap();
        let _ = std::fs::remove_file(&temp);
        assert_eq!(snapshot.fetched_at, Some(1_700_000_000_000));
        assert_eq!(select(snapshot.models.get("openai/m").unwrap(), 1), Some((1.0, 1.0, 1.0, 2.0)));
    }
    #[test]
    fn snapshot_load_ignores_wrong_version_and_missing_file() {
        let temp = std::env::temp_dir().join(format!("models-dev-pricing-{}-{:?}-v3.json", std::process::id(), std::thread::current().id()));
        std::fs::write(&temp, r#"{"version":3,"providers":{"openai":[{"id":"m","cost":{"input":1,"output":2}}]}}"#).unwrap();
        assert!(read_snapshot_at(&temp).is_none());
        let _ = std::fs::remove_file(&temp);
        assert!(read_snapshot_at(&temp).is_none());
    }
}
