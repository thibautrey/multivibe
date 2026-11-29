//! Materialized four-source catalog produced by the control plane. No network on the edge.
//!
//! # Threading and refresh contract
//!
//! The catalog may reach 96 MiB, so nothing here reads or parses it on a request
//! path. [`CACHE`] holds an `Arc<RwLock<Arc<Catalog>>>` snapshot and a single
//! detached `std::thread` owns every reload:
//!
//! * the first [`enrich`] call loads the file synchronously once, so a cold
//!   process still serves metadata immediately, then publishes that snapshot
//!   and starts the refresher;
//! * the refresher wakes every [`REFRESH_INTERVAL`], re-reads the file with
//!   `std::fs` outside every lock and swaps the `Arc` in place; a read, parse or
//!   version-check failure keeps the previous snapshot untouched;
//! * it only reloads when requests happened since the last successful load, so
//!   an idle process never re-parses the catalog;
//! * [`enrich`] takes the read lock only long enough to clone the `Arc`, so no
//!   lock, file IO or parse is held while enriching;
//! * [`Catalog`] is immutable once published and indexes records by
//!   `(provider, id)` and by bare/canonical id, so resolving a model never
//!   scans the catalog.
use serde_json::{Value, json};
use std::{
    borrow::Cow,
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
/// How often the refresher considers reloading the catalog.
const REFRESH_INTERVAL: Duration = Duration::from_secs(30);

/// Immutable, fully indexed view of the materialized catalog.
#[derive(Default)]
struct Catalog {
    /// `provider -> id -> record`; the first record wins for a duplicated id,
    /// matching the previous linear `find` over the provider list.
    by_provider: HashMap<String, HashMap<String, Arc<Value>>>,
    /// Cross-provider candidates in file order, keyed by bare id and by
    /// `knowledge.canonicalId`. Empty lists are never stored.
    by_id: HashMap<String, Vec<Arc<Value>>>,
}

impl Catalog {
    /// Indexes the raw `(provider -> models)` map once, at load time.
    fn new(providers: HashMap<String, Vec<Value>>) -> Self {
        let mut ordered = providers.into_iter().collect::<Vec<_>>();
        // Provider order only affects the cross-provider consensus arrays;
        // sorting keeps that output stable instead of hash-order dependent.
        ordered.sort_by(|a, b| a.0.cmp(&b.0));
        let mut catalog = Catalog::default();
        let Catalog {
            by_provider,
            by_id,
        } = &mut catalog;
        for (provider, models) in ordered {
            let provider_models = by_provider.entry(provider).or_default();
            for model in models {
                // Records without a string id can never match a lookup.
                let Some(id) = model["id"].as_str().map(str::to_owned) else {
                    continue;
                };
                let canonical = model
                    .pointer("/knowledge/canonicalId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let model = Arc::new(model);
                provider_models
                    .entry(id.clone())
                    .or_insert_with(|| Arc::clone(&model));
                by_id.entry(id.clone()).or_default().push(Arc::clone(&model));
                if let Some(canonical) = canonical.filter(|canonical| *canonical != id) {
                    by_id
                        .entry(canonical)
                        .or_default()
                        .push(Arc::clone(&model));
                }
            }
        }
        catalog
    }
}

static CACHE: OnceLock<RwLock<Arc<Catalog>>> = OnceLock::new();
/// Requests served since the last successful load; `0` means the refresher can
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

fn read_catalog() -> Option<Catalog> {
    read_catalog_at(&catalog_path())
}

fn read_catalog_at(path: &std::path::Path) -> Option<Catalog> {
    if !std::fs::metadata(path).is_ok_and(|m| m.len() <= MAX_CATALOG_BYTES) {
        return None;
    }
    let mut value: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    if value["version"] != 2 || value["unifiedVersion"] != 1 {
        return None;
    }
    // Move `providers` out instead of cloning the whole tree.
    serde_json::from_value(value["providers"].take())
        .ok()
        .map(Catalog::new)
}

/// Current snapshot; the read lock is released before the caller uses it.
fn snapshot() -> Arc<Catalog> {
    let cache = CACHE.get_or_init(|| {
        // One synchronous load keeps a cold process from serving
        // metadata-free models; the refresher takes over afterwards.
        RwLock::new(Arc::new(read_catalog().unwrap_or_default()))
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
    // Detached for the process lifetime: the catalog is process-wide state.
    if std::thread::Builder::new()
        .name("models-metadata-refresh".to_owned())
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
        // A failed load keeps the previous snapshot: a missing, oversized,
        // unparsable or wrong-version file must not blank live metadata.
        let Some(catalog) = read_catalog() else {
            continue;
        };
        let mut slot = cache.write().unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Arc::new(catalog);
        USES.store(0, Ordering::Relaxed);
    }
}

fn resolve<'a>(catalog: &'a Catalog, provider: &str, id: &str) -> Option<Cow<'a, Value>> {
    // Provider-qualified matches never borrow another host's controls or prices.
    if let Some(found) = catalog.by_provider.get(provider).and_then(|models| models.get(id)) {
        return Some(Cow::Borrowed(found.as_ref()));
    }
    // A local routing id may identify several deployments. Transfer only agreed facts.
    let candidates = catalog.by_id.get(id)?;
    let mut result = json!({"id": id});
    let mut sources = Vec::new();
    let mut conflicts = serde_json::Map::new();
    for candidate in candidates {
        if let Some(records) = candidate.pointer("/knowledge/sources").and_then(Value::as_array) {
            sources.extend(records.iter().cloned());
        }
    }
    for key in ["name", "context", "inputLimit", "output", "input", "outputModalities", "tools", "reasoning", "efforts", "defaultEffort", "toggle", "budget", "structuredOutput", "temperature"] {
        let values = candidates.iter().filter_map(|m| m.get(key)).collect::<Vec<_>>();
        if let Some(first) = values.first() {
            if values.iter().all(|v| *v == *first) {
                result[key] = (*first).clone();
            } else {
                conflicts.insert(key.to_owned(), Value::Array(values.iter().map(|v| (*v).clone()).collect()));
                if ["efforts", "input", "outputModalities"].contains(&key) {
                    if let Some(first) = first.as_array() {
                        let common = first.iter().filter(|item| values.iter().all(|v| v.as_array().is_some_and(|a| a.contains(item)))).cloned().collect::<Vec<_>>();
                        if !common.is_empty() {
                            result[key] = json!(common);
                        }
                    }
                }
            }
        }
    }
    result["knowledge"] = json!({"sources": sources, "conflicts": conflicts, "match": "cross-provider-consensus"});
    Some(Cow::Owned(result))
}

pub(super) fn enrich(models: &mut [Value]) {
    let catalog = snapshot();
    enrich_with(models, &catalog);
}

fn enrich_with(models: &mut [Value], catalog: &Catalog) {
    for model in models.iter_mut() {
        let Some(id) = model["id"].as_str() else { continue; };
        let provider = model.pointer("/metadata/sdk_provider").or_else(|| model.pointer("/metadata/provider")).and_then(Value::as_str).unwrap_or("");
        let bare = id.strip_prefix(provider).and_then(|rest| rest.strip_prefix('/')).unwrap_or(id);
        let Some(record) = resolve(catalog, provider, bare) else { continue; };
        let record = record.as_ref();
        let Some(metadata) = model.get_mut("metadata").and_then(Value::as_object_mut) else { continue; };
        metadata.insert("model_knowledge".to_owned(), record["knowledge"].clone());
        for (source, target) in [("name", "display_name"), ("context", "context_window"), ("inputLimit", "max_input_tokens"), ("output", "max_output_tokens"), ("input", "input_modalities"), ("outputModalities", "output_modalities"), ("tools", "supports_tools"), ("reasoning", "supports_reasoning"), ("structuredOutput", "supports_structured_output"), ("temperature", "supports_temperature"), ("defaultEffort", "default_reasoning_level"), ("cost", "pricing")] {
            if let Some(value) = record.get(source).filter(|v| !v.is_null()) {
                if metadata.get(target).is_none_or(Value::is_null) { metadata.insert(target.to_owned(), value.clone()); }
            }
        }
        if metadata.get("reasoning_options").is_none() {
            let mut options = Vec::new();
            if let Some(efforts) = record.get("efforts") { options.push(json!({"type":"effort","values":efforts})); }
            if record["toggle"] == true { options.push(json!({"type":"toggle"})); }
            if let Some(budget) = record.get("budget").and_then(Value::as_object) { let mut b = budget.clone(); b.insert("type".to_owned(), json!("budget_tokens")); options.push(Value::Object(b)); }
            if !options.is_empty() { metadata.insert("reasoning_options".to_owned(), json!(options)); }
        }
    }
}

pub(super) fn codex_reasoning(info: &mut Value, metadata: &Value) {
    if metadata["supports_reasoning"] == false { return; }
    let levels = metadata["reasoning_options"].as_array().and_then(|options| options.iter().find(|o| o["type"] == "effort")).and_then(|o| o["values"].as_array());
    if let Some(levels) = levels {
        // Native upstream Codex metadata remains authoritative when populated.
        if info["supported_reasoning_levels"].as_array().is_none_or(Vec::is_empty) {
            info["supported_reasoning_levels"] = json!(levels.iter().filter_map(Value::as_str).filter(|s| !["default", "off"].contains(s)).map(|effort| json!({"effort":effort,"description":format!("{effort} reasoning effort")})).collect::<Vec<_>>());
        }
    }
    if info.get("default_reasoning_level").is_none() {
        if let Some(default) = metadata.get("default_reasoning_level").and_then(Value::as_str) {
            if info["supported_reasoning_levels"].as_array().is_some_and(|levels| levels.iter().any(|l| l["effort"] == default)) { info["default_reasoning_level"] = json!(default); }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn catalog(providers: HashMap<String, Vec<Value>>) -> Catalog {
        Catalog::new(providers)
    }
    #[test]
    fn local_deployments_keep_common_efforts_and_report_host_differences() {
        let db = catalog(HashMap::from([
            ("a".to_owned(), vec![json!({"id":"local-reasoner","reasoning":true,"efforts":["low","medium","xhigh"],"knowledge":{"sources":[]}})]),
            ("b".to_owned(), vec![json!({"id":"local-reasoner","reasoning":true,"efforts":["none","low","medium","high"],"knowledge":{"sources":[]}})])]));
        let result = resolve(&db, "openai-compatible", "local-reasoner").unwrap();
        assert_eq!(result["efforts"],json!(["low","medium"]));
        assert!(result["knowledge"]["conflicts"].get("efforts").is_some());
    }
    #[test]
    fn provider_identity_runtime_precedence_and_consensus() {
        let db = catalog(HashMap::from([
            ("a".to_owned(), vec![json!({"id":"reasoner","context":100,"reasoning":true,"efforts":["low","high"],"defaultEffort":"high","knowledge":{"sources":[{"source":"pi"}]}})]),
            ("b".to_owned(), vec![json!({"id":"reasoner","context":200,"reasoning":true,"efforts":["medium"],"knowledge":{"sources":[]}})])]));
        let mut models = vec![json!({"id":"reasoner","metadata":{"provider":"a","context_window":500}}),json!({"id":"reasoner","metadata":{"provider":"openai-compatible"}})];
        enrich_with(&mut models, &db);
        assert_eq!(models[0]["metadata"]["context_window"],500);
        assert_eq!(models[0]["metadata"]["supports_reasoning"],true);
        assert_eq!(models[0]["metadata"]["reasoning_options"][0]["values"],json!(["low","high"]));
        assert!(models[1]["metadata"].get("reasoning_options").is_none());
        assert!(models[1]["metadata"]["model_knowledge"]["conflicts"].get("efforts").is_some());
        let mut info=json!({"supported_reasoning_levels":[]}); codex_reasoning(&mut info,&models[0]["metadata"]);
        assert_eq!(info["default_reasoning_level"],"high");
        assert_eq!(info["supported_reasoning_levels"][1]["effort"],"high");
        assert!(resolve(&db,"a","unknown").is_none());
    }
    #[test]
    fn indexes_keep_first_provider_record_and_canonical_fallback() {
        let db = catalog(HashMap::from([
            ("a".to_owned(), vec![json!({"id":"dup","context":7,"knowledge":{"sources":[]}}),json!({"id":"dup","context":9,"knowledge":{"sources":[]}})]),
            ("c".to_owned(), vec![json!({"id":"dup-canonical","knowledge":{"canonicalId":"dup","sources":[{"source":"c"}]}})])]));
        // The first record of a provider list wins, as the old linear `find` did.
        assert_eq!(resolve(&db, "a", "dup").unwrap()["context"], 7);
        // A provider miss falls back to every record reporting that canonical id.
        let consensus = resolve(&db, "missing", "dup").unwrap();
        assert_eq!(consensus["knowledge"]["match"], "cross-provider-consensus");
        assert_eq!(consensus["knowledge"]["sources"], json!([{"source":"c"}]));
        assert_eq!(consensus["knowledge"]["conflicts"]["context"], json!([7, 9]));
        assert_eq!(resolve(&db, "c", "dup-canonical").unwrap()["knowledge"]["canonicalId"], "dup");
        let mut models = vec![json!({"id":"dup","metadata":{"provider":"missing"}})];
        enrich_with(&mut models, &db);
        assert!(models[0]["metadata"].get("context_window").is_none());
        assert_eq!(models[0]["metadata"]["model_knowledge"]["conflicts"]["context"], json!([7, 9]));
        assert!(resolve(&db, "missing", "nope").is_none());
    }
    #[test]
    fn catalog_load_keeps_size_and_version_guards() {
        let temp = std::env::temp_dir().join(format!("models-dev-metadata-{}-{:?}.json", std::process::id(), std::thread::current().id()));
        std::fs::write(&temp, r#"{"version":2,"unifiedVersion":1,"providers":{"a":[{"id":"m","context":3,"knowledge":{"sources":[]}}]}}"#).unwrap();
        let catalog = read_catalog_at(&temp).unwrap();
        assert_eq!(resolve(&catalog, "a", "m").unwrap()["context"], 3);
        std::fs::write(&temp, r#"{"version":2,"unifiedVersion":2,"providers":{"a":[{"id":"m"}]}}"#).unwrap();
        assert!(read_catalog_at(&temp).is_none());
        std::fs::write(&temp, r#"{"version":1,"unifiedVersion":1,"providers":{"a":[{"id":"m"}]}}"#).unwrap();
        assert!(read_catalog_at(&temp).is_none());
        let _ = std::fs::remove_file(&temp);
        assert!(read_catalog_at(&temp).is_none());
    }
}
