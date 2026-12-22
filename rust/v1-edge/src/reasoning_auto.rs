//! Automatic reasoning-effort selection (`reasoning_effort: "auto"`).
//!
//! A model or alias that advertises `"auto"` in its `reasoning_options`
//! effort values delegates the choice of a concrete reasoning tier to a
//! classifier model. The edge asks the classifier for one choice among the
//! model's other advertised levels, bounds the call with a timeout, caches the
//! decision per conversation and latest user message, and falls back to the
//! model's declared default when the classifier is unavailable or malformed.
//!
//! This module holds the pure request/metadata helpers; the async classifier
//! call lives in the edge loop where account admission, retries and usage
//! accounting already exist.

use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};

pub const AUTO_LEVEL: &str = "auto";
const STANDARD_LEVELS: [&str; 9] = [
    "none", "lite", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];
const MAX_PROMPT_CHARS: usize = 8_000;
const DEFAULT_TIMEOUT_MS: u64 = 10_000;
const MIN_TIMEOUT_MS: u64 = 500;
const MAX_TIMEOUT_MS: u64 = 60_000;
const CACHE_MAX_ENTRIES: usize = 4_096;
const CACHE_TTL_MS: u64 = 30 * 60 * 1_000;

const CLASSIFIER_INSTRUCTIONS: &str = "Choose the lowest listed effort level that is adequate to answer the task correctly. \
Use none for greetings, thanks, casual conversation, acknowledgements, simple factual questions, unit conversions, translations, formatting, simple rewrites and one-line corrections that need no analysis. \
Use low for summarizing or analyzing a document, extracting information from provided text, or a simple single-step task with an obvious approach. \
Use medium for comparing options or architectures, planning, routine code changes, or well-defined tasks with several steps and some judgement. \
Use high for complex debugging, architecture design, distributed systems, difficult mathematics, consequential analysis, or long-horizon tasks with many interacting constraints. \
Use xhigh or max only for exceptionally difficult tasks where extended reasoning is likely to materially improve correctness. \
Never choose a higher level just because the prompt is long or technical.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoReasoningConfig {
    pub classifier_model: String,
    pub timeout_ms: u64,
}

/// Read `settings.autoReasoning` while keeping the store field opaque elsewhere.
pub fn config_from_value(value: Option<&Value>) -> Option<AutoReasoningConfig> {
    let object = value?.as_object()?;
    let classifier_model = object
        .get("classifierModel")
        .or_else(|| object.get("classifier_model"))
        .and_then(Value::as_str)?
        .trim();
    if classifier_model.is_empty() || classifier_model.len() > 200 {
        return None;
    }
    let timeout_ms = object
        .get("timeoutMs")
        .or_else(|| object.get("timeout_ms"))
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    Some(AutoReasoningConfig {
        classifier_model: classifier_model.to_owned(),
        timeout_ms,
    })
}

/// Where an `"auto"` reasoning request stores its effort value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffortCarrier {
    TopLevelReasoningEffort,
    ReasoningEffort,
    AnthropicOutputEffort,
}

fn is_auto(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|text| text.trim().eq_ignore_ascii_case(AUTO_LEVEL))
}

/// Concrete or `auto` effort carried by a Chat Completions, Responses or
/// Anthropic request, independent of whether the client explicitly sent it.
pub fn requested_effort(body: &Value) -> Option<String> {
    [
        body.get("reasoning_effort"),
        body.pointer("/reasoning/effort"),
        body.pointer("/output_config/effort"),
    ]
    .into_iter()
    .flatten()
    .find_map(Value::as_str)
    .map(str::trim)
    .filter(|value| !value.is_empty())
    .map(str::to_ascii_lowercase)
}

/// Locate an `"auto"` effort request on Chat Completions, Responses or Anthropic.
pub fn auto_effort_carrier(body: &Value) -> Option<EffortCarrier> {
    if is_auto(body.get("reasoning_effort")) {
        return Some(EffortCarrier::TopLevelReasoningEffort);
    }
    if is_auto(body.pointer("/reasoning/effort")) {
        return Some(EffortCarrier::ReasoningEffort);
    }
    if is_auto(body.pointer("/output_config/effort")) {
        return Some(EffortCarrier::AnthropicOutputEffort);
    }
    None
}

/// Put a resolved effort on a request that omitted the field entirely, using
/// the carrier the upstream route understands. Existing carriers keep their
/// shape; Responses requests get `reasoning.effort`, Chat requests get
/// `reasoning_effort`.
pub fn inject_effort(body: &mut Value, path: &str, level: &str) {
    if let Some(carrier) = auto_effort_carrier(body) {
        set_effort(body, carrier, level);
        return;
    }
    if body.get("reasoning_effort").is_some() {
        set_effort(body, EffortCarrier::TopLevelReasoningEffort, level);
        return;
    }
    if body.pointer("/reasoning/effort").is_some() {
        set_effort(body, EffortCarrier::ReasoningEffort, level);
        return;
    }
    if body.pointer("/output_config/effort").is_some() {
        set_effort(body, EffortCarrier::AnthropicOutputEffort, level);
        return;
    }
    let Some(object) = body.as_object_mut() else {
        return;
    };
    if path.contains("chat/completions") || path.ends_with("/messages") {
        object.insert(
            "reasoning_effort".to_owned(),
            Value::String(level.to_owned()),
        );
        return;
    }
    if path.ends_with("/responses") || path.contains("/responses/") {
        let reasoning = object
            .entry("reasoning")
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(reasoning) = reasoning.as_object_mut() {
            reasoning.insert("effort".to_owned(), Value::String(level.to_owned()));
        }
    }
}

/// Replace the vehicle that carried `"auto"` with the resolved concrete level.
pub fn set_effort(body: &mut Value, carrier: EffortCarrier, level: &str) {
    match carrier {
        EffortCarrier::TopLevelReasoningEffort => {
            if let Some(object) = body.as_object_mut() {
                object.insert(
                    "reasoning_effort".to_owned(),
                    Value::String(level.to_owned()),
                );
            }
        }
        EffortCarrier::ReasoningEffort => {
            if let Some(reasoning) = body.get_mut("reasoning").and_then(Value::as_object_mut) {
                reasoning.insert("effort".to_owned(), Value::String(level.to_owned()));
            }
        }
        EffortCarrier::AnthropicOutputEffort => {
            if let Some(output) = body.get_mut("output_config").and_then(Value::as_object_mut) {
                output.insert("effort".to_owned(), Value::String(level.to_owned()));
            }
        }
    }
}

/// Concrete target levels and safe fallback advertised alongside `"auto"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoEffortOffer {
    pub targets: Vec<String>,
    pub fallback: String,
}

/// Extract the `"auto"` offer from a model entry's metadata.
pub fn auto_offer(metadata: &Value) -> Option<AutoEffortOffer> {
    auto_offer_from_metadata(metadata, true)
}

/// An alias whose id names an automatic variant (`<name>-auto`) may omit the
/// literal `auto` option while still advertising concrete reasoning tiers; the
/// edge then chooses the tier itself on the first request of a session.
pub fn implicit_auto_offer(metadata: &Value) -> Option<AutoEffortOffer> {
    auto_offer_from_metadata(metadata, false)
}

fn auto_offer_from_metadata(metadata: &Value, require_auto: bool) -> Option<AutoEffortOffer> {
    let options = metadata.get("reasoning_options")?.as_array()?;
    let values = options
        .iter()
        .find(|option| option.get("type").and_then(Value::as_str) == Some("effort"))?
        .get("values")?
        .as_array()?;
    let mut has_auto = false;
    let mut targets: Vec<String> = Vec::new();
    for raw in values {
        let Some(value) = raw.as_str() else { continue };
        let level = value.trim().to_ascii_lowercase();
        if level == AUTO_LEVEL {
            has_auto = true;
            continue;
        }
        if STANDARD_LEVELS.contains(&level.as_str()) && !targets.contains(&level) {
            targets.push(level);
        }
    }
    if (require_auto && !has_auto) || targets.is_empty() {
        return None;
    }
    let declared_default = metadata
        .get("default_reasoning_level")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase());
    let fallback = declared_default
        .filter(|value| targets.contains(value))
        .or_else(|| {
            ["medium", "low", "high"]
                .into_iter()
                .find(|value| targets.iter().any(|target| target == value))
                .map(str::to_owned)
        })
        .unwrap_or_else(|| targets[0].clone());
    Some(AutoEffortOffer { targets, fallback })
}

fn content_text(content: &Value) -> Option<String> {
    if let Some(text) = content.as_str() {
        let text = text.trim();
        return (!text.is_empty()).then(|| text.to_owned());
    }
    let parts = content.as_array()?;
    let mut texts = Vec::new();
    for part in parts {
        if let Some(text) = part.get("text").and_then(Value::as_str) {
            let text = text.trim();
            if !text.is_empty() {
                texts.push(text);
            }
        }
    }
    (!texts.is_empty()).then(|| texts.join("\n"))
}

fn truncate_prompt(text: String) -> String {
    text.chars().take(MAX_PROMPT_CHARS).collect()
}

fn latest_user_message_in_array(items: &[Value]) -> Option<String> {
    for item in items.iter().rev() {
        let role = item
            .get("role")
            .and_then(Value::as_str)
            .map(|role| role.trim().to_ascii_lowercase());
        if role.as_deref() != Some("user") {
            continue;
        }
        if let Some(text) = item.get("content").and_then(content_text) {
            return Some(truncate_prompt(text));
        }
    }
    None
}

/// Latest user text of a Chat Completions, Responses or Anthropic request.
pub fn latest_user_prompt(body: &Value) -> Option<String> {
    if let Some(messages) = body.get("messages").and_then(Value::as_array)
        && let Some(text) = latest_user_message_in_array(messages)
    {
        return Some(text);
    }
    match body.get("input") {
        Some(Value::String(text)) => {
            let text = text.trim();
            (!text.is_empty()).then(|| truncate_prompt(text.to_owned()))
        }
        Some(Value::Array(items)) => latest_user_message_in_array(items),
        Some(item) if item.is_object() => {
            let role = item.get("role").and_then(Value::as_str);
            (role == Some("user"))
                .then(|| item.get("content").and_then(content_text))
                .flatten()
                .map(truncate_prompt)
        }
        _ => None,
    }
}

fn level_description(level: &str) -> &'static str {
    match level {
        "lite" => "Very light task where speed matters most.",
        "none" => {
            "No reasoning needed: greeting, acknowledgement, simple factual lookup, translation, formatting, or a trivial single-step answer."
        }
        "minimal" => "Minimal reasoning for a very simple task where speed matters most.",
        "low" => {
            "Short scoped task: summarize or analyze a document, extract facts, or straightforward one-step work."
        }
        "medium" => {
            "Well-defined multi-step task with some judgement: compare options, routine code change, short plan."
        }
        "high" => {
            "Complex task: difficult debugging, architecture, distributed systems, difficult math, many interacting constraints, long-horizon work."
        }
        "xhigh" => {
            "Especially difficult or long-horizon work where extended reasoning is likely to improve correctness."
        }
        "max" => "Extremely difficult task where the maximum available reasoning is justified.",
        "ultra" => "The most demanding task, where the highest reasoning tier is justified.",
        _ => "Reasoning effort level.",
    }
}

/// The OpenAI Decisions request sent to the configured classifier model.
pub fn classifier_body(classifier_model: &str, prompt: &str, offer: &AutoEffortOffer) -> Value {
    let choices = offer
        .targets
        .iter()
        .map(|level| {
            json!({
                "value": level,
                "description": level_description(level),
            })
        })
        .collect::<Vec<_>>();
    let mut body = Map::new();
    body.insert(
        "model".to_owned(),
        Value::String(classifier_model.to_owned()),
    );
    body.insert("input".to_owned(), Value::String(prompt.to_owned()));
    body.insert(
        "questions".to_owned(),
        json!([{
            "type": "choice",
            "name": "effort",
            "instructions": CLASSIFIER_INSTRUCTIONS,
            "choices": choices,
        }]),
    );
    Value::Object(body)
}

/// Read the classifier's named effort choice, accepting only an offered target.
pub fn parse_choice(response: &Value, targets: &[String]) -> Option<String> {
    let answers = response.get("answers")?.as_array()?;
    for answer in answers {
        if answer.get("name").and_then(Value::as_str) != Some("effort") {
            continue;
        }
        if answer.get("type").and_then(Value::as_str) != Some("choice") {
            return None;
        }
        let choice = answer
            .get("choice")
            .and_then(Value::as_str)?
            .trim()
            .to_ascii_lowercase();
        return targets
            .iter()
            .any(|target| target == &choice)
            .then_some(choice);
    }
    None
}

fn digest(parts: &[&str]) -> String {
    let mut hasher = DefaultHasher::new();
    for part in parts {
        part.len().hash(&mut hasher);
        part.hash(&mut hasher);
    }
    format!("{:016x}", hasher.finish())
}

/// Session-sticky cache key for an alias that chooses a tier once on the first
/// request of a conversation. The prompt is intentionally absent, so later
/// turns in the same session reuse the chosen variant instead of classifying
/// each user message again.
pub fn session_cache_key(
    application: &str,
    session: &str,
    model: &str,
    classifier_model: &str,
    offer: &AutoEffortOffer,
) -> String {
    let targets = offer.targets.join(",");
    digest(&[
        "session-sticky",
        application,
        session,
        model,
        classifier_model,
        &targets,
    ])
}

/// Privacy-preserving cache key: only a digest of the prompt is retained.
pub fn cache_key(
    application: &str,
    session: &str,
    model: &str,
    prompt: &str,
    classifier_model: &str,
    offer: &AutoEffortOffer,
) -> String {
    let targets = offer.targets.join(",");
    digest(&[
        application,
        session,
        model,
        prompt,
        classifier_model,
        &targets,
    ])
}

/// Bounded decision cache reclaimed on expiry or overflow.
#[derive(Default)]
pub struct AutoReasoningCache {
    entries: HashMap<String, (String, u64)>,
}

impl AutoReasoningCache {
    pub fn get(&mut self, key: &str, now_ms: u64) -> Option<String> {
        let (level, expires_at) = self.entries.get(key)?;
        if *expires_at > now_ms {
            return Some(level.clone());
        }
        self.entries.remove(key);
        None
    }

    pub fn insert(&mut self, key: String, level: String, now_ms: u64) {
        if self.entries.len() >= CACHE_MAX_ENTRIES {
            self.entries
                .retain(|_, (_, expires_at)| *expires_at > now_ms);
            if self.entries.len() >= CACHE_MAX_ENTRIES {
                self.entries.clear();
            }
        }
        self.entries
            .insert(key, (level, now_ms.saturating_add(CACHE_TTL_MS)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer() -> AutoEffortOffer {
        AutoEffortOffer {
            targets: vec![
                "none".to_owned(),
                "low".to_owned(),
                "medium".to_owned(),
                "high".to_owned(),
            ],
            fallback: "medium".to_owned(),
        }
    }

    #[test]
    fn offer_requires_auto_and_keeps_concrete_levels() {
        let metadata = json!({
            "reasoning_options": [{"type": "effort", "values": ["auto", "none", "low", "medium", "high"]}],
            "default_reasoning_level": "high"
        });
        assert_eq!(
            auto_offer(&metadata),
            Some(AutoEffortOffer {
                targets: vec![
                    "none".to_owned(),
                    "low".to_owned(),
                    "medium".to_owned(),
                    "high".to_owned(),
                ],
                fallback: "high".to_owned(),
            })
        );
        assert!(
            auto_offer(&json!({
                "reasoning_options": [{"type": "effort", "values": ["low", "high"]}]
            }))
            .is_none()
        );
        assert!(
            auto_offer(&json!({
                "reasoning_options": [{"type": "effort", "values": ["auto"]}]
            }))
            .is_none()
        );
    }

    #[test]
    fn fallback_prefers_declared_default_then_medium() {
        let metadata = json!({
            "reasoning_options": [{"type": "effort", "values": ["auto", "none", "low", "medium", "high"]}],
            "default_reasoning_level": "max"
        });
        assert_eq!(auto_offer(&metadata).unwrap().fallback, "medium");
        let metadata = json!({
            "reasoning_options": [{"type": "effort", "values": ["auto", "low", "high"]}]
        });
        assert_eq!(auto_offer(&metadata).unwrap().fallback, "low");
    }

    #[test]
    fn carrier_detects_and_replaces_chat_and_responses_fields() {
        let mut chat = json!({"reasoning_effort": "AUTO", "messages": []});
        let carrier = auto_effort_carrier(&chat).unwrap();
        assert_eq!(carrier, EffortCarrier::TopLevelReasoningEffort);
        set_effort(&mut chat, carrier, "high");
        assert_eq!(chat["reasoning_effort"], "high");

        let mut responses = json!({"reasoning": {"effort": "auto", "summary": "auto"}});
        let carrier = auto_effort_carrier(&responses).unwrap();
        assert_eq!(carrier, EffortCarrier::ReasoningEffort);
        set_effort(&mut responses, carrier, "none");
        assert_eq!(responses["reasoning"]["effort"], "none");
        assert_eq!(responses["reasoning"]["summary"], "auto");

        let mut anthropic = json!({"output_config": {"effort": "auto"}});
        let carrier = auto_effort_carrier(&anthropic).unwrap();
        assert_eq!(carrier, EffortCarrier::AnthropicOutputEffort);
        set_effort(&mut anthropic, carrier, "low");
        assert_eq!(anthropic["output_config"]["effort"], "low");
    }

    #[test]
    fn latest_user_prompt_reads_chat_responses_and_parts() {
        let chat = json!({
            "messages": [
                {"role": "system", "content": "system"},
                {"role": "user", "content": " Bonjour "},
                {"role": "assistant", "content": "Salut"},
                {"role": "user", "content": [{"type": "text", "text": "Analyse"}, {"type": "text", "text": "ce document"}]}
            ]
        });
        assert_eq!(
            latest_user_prompt(&chat).as_deref(),
            Some("Analyse\nce document")
        );
        let responses = json!({
            "input": [
                {"role": "user", "content": [{"type": "input_text", "text": "Greeting"}]},
                {"role": "assistant", "content": [{"type": "output_text", "text": "Hi"}]}
            ]
        });
        assert_eq!(latest_user_prompt(&responses).as_deref(), Some("Greeting"));
        assert_eq!(
            latest_user_prompt(&json!({"input": "plain task"})).as_deref(),
            Some("plain task")
        );
    }

    #[test]
    fn classifier_body_and_choice_parser_respect_offered_targets() {
        let offer = offer();
        let body = classifier_body("classifier", "Analyse ce document", &offer);
        assert_eq!(body["model"], "classifier");
        assert_eq!(body["input"], "Analyse ce document");
        assert_eq!(body["questions"][0]["type"], "choice");
        assert_eq!(body["questions"][0]["name"], "effort");
        assert_eq!(
            body["questions"][0]["choices"]
                .as_array()
                .unwrap()
                .iter()
                .map(|choice| choice["value"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["none", "low", "medium", "high"]
        );
        let response = json!({
            "answers": [{"type": "choice", "name": "effort", "choice": "high", "confidence": 0.9}]
        });
        assert_eq!(
            parse_choice(&response, &offer.targets).as_deref(),
            Some("high")
        );
        let invalid = json!({
            "answers": [{"type": "choice", "name": "effort", "choice": "max", "confidence": 0.9}]
        });
        assert_eq!(parse_choice(&invalid, &offer.targets), None);
    }

    #[test]
    fn cache_reuses_decision_until_same_prompt_in_session() {
        let offer = offer();
        let key = cache_key("app", "session", "alias", "hello", "classifier", &offer);
        let changed = cache_key("app", "session", "alias", "complex", "classifier", &offer);
        assert_ne!(key, changed);
        assert_eq!(key.len(), 16);
        let mut cache = AutoReasoningCache::default();
        cache.insert(key.clone(), "low".to_owned(), 1_000);
        assert_eq!(cache.get(&key, 2_000).as_deref(), Some("low"));
        assert_eq!(cache.get(&key, 1_000 + CACHE_TTL_MS + 1), None);
    }

    #[test]
    fn implicit_alias_offer_and_injected_effort_cover_missing_fields() {
        let metadata = json!({
            "reasoning_options": [{"type": "effort", "values": ["lite", "low", "high", "ultra"]}],
        });
        assert!(auto_offer(&metadata).is_none());
        let offer = implicit_auto_offer(&metadata).unwrap();
        assert_eq!(offer.targets, vec!["lite", "low", "high", "ultra"]);
        assert_eq!(offer.fallback, "low");

        let mut chat = json!({"model": "alias", "messages": []});
        inject_effort(&mut chat, "/v1/chat/completions", "high");
        assert_eq!(chat["reasoning_effort"], "high");

        let mut responses = json!({"model": "alias", "input": "task"});
        inject_effort(&mut responses, "/v1/responses", "ultra");
        assert_eq!(responses["reasoning"]["effort"], "ultra");
        assert_eq!(requested_effort(&responses).as_deref(), Some("ultra"));
    }

    #[test]
    fn session_cache_key_omits_the_prompt_and_separates_sessions() {
        let offer = offer();
        let first = session_cache_key("app", "one", "alias", "classifier", &offer);
        let second = session_cache_key("app", "two", "alias", "classifier", &offer);
        assert_ne!(first, second);
        let prompt_key = cache_key("app", "one", "alias", "hello", "classifier", &offer);
        assert_ne!(first, prompt_key);
    }

    #[test]
    fn config_requires_classifier_and_clamps_timeout() {
        assert_eq!(config_from_value(None), None);
        assert_eq!(
            config_from_value(Some(&json!({"classifierModel": " "}))),
            None
        );
        assert_eq!(
            config_from_value(Some(
                &json!({"classifierModel": "decision", "timeoutMs": 12})
            ))
            .unwrap()
            .timeout_ms,
            MIN_TIMEOUT_MS
        );
        assert_eq!(
            config_from_value(Some(
                &json!({"classifierModel": "decision", "timeoutMs": 999_999})
            ))
            .unwrap()
            .timeout_ms,
            MAX_TIMEOUT_MS
        );
    }
}
