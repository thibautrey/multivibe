//! System One (Open System One 2026-11-12) ingress contract for the edge.
//!
//! Two execution paths share the same validated contract:
//!
//! * `native` forwards the System One JSON to an account whose provider speaks
//!   the protocol; the upstream response is validated and relayed unchanged.
//! * `adapter` maps noul/choice/score onto the typed Decisions contract that an
//!   OpenAI-compatible account already implements, then maps the scored answer
//!   back. Probabilities therefore come from a real scoring endpoint, never
//!   from generated text.
//!
//! The module never logs state, instructions or assets, and it holds no
//! credentials: account selection, auth, admission and usage stay in the edge
//! pipeline.

use axum::{body::Body, http::StatusCode, response::Response};
use serde_json::{Map, Value, json};

const DEFAULT_MAX_QUESTIONS: usize = 32;
const MAX_CHOICES: usize = 255;
const MAX_SCORE_LEVELS: usize = 10;
const DISTRIBUTION_TOLERANCE: f64 = 1e-3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Native,
    Adapter,
}

#[derive(Debug, Clone)]
pub struct ModelConfig {
    pub enabled: bool,
    pub mode: Mode,
    pub upstream_model: Option<String>,
    pub question_types: Vec<String>,
    pub max_questions: usize,
}

impl Default for ModelConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            mode: Mode::Adapter,
            upstream_model: None,
            question_types: vec!["noul".to_owned(), "choice".to_owned(), "score".to_owned()],
            max_questions: DEFAULT_MAX_QUESTIONS,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ContractError {
    pub status: StatusCode,
    pub code: String,
    pub param: Option<String>,
    pub message: String,
}

impl ContractError {
    fn bad(code: &str, param: Option<&str>, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: code.to_owned(),
            param: param.map(str::to_owned),
            message: message.into(),
        }
    }

    fn refused(param: Option<&str>, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "refused".to_owned(),
            param: param.map(str::to_owned),
            message: message.into(),
        }
    }

    fn upstream(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_GATEWAY,
            code: "invalid_upstream_response".to_owned(),
            param: None,
            message: message.into(),
        }
    }

    pub fn to_response(&self) -> Response {
        let value = json!({
            "error": {
                "type": if self.status == StatusCode::UNPROCESSABLE_ENTITY {
                    "refusal"
                } else {
                    "invalid_request_error"
                },
                "code": self.code,
                "param": self.param,
                "message": self.message,
            }
        });
        let body = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
        Response::builder()
            .status(self.status)
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(Body::from(body))
            .unwrap_or_else(|_| Response::new(Body::from("{}")))
    }
}

#[derive(Debug, Clone)]
pub enum QuestionKind {
    Noul {
        criteria: Option<(Option<String>, Option<String>)>,
    },
    Choice {
        choices: Vec<(String, Option<String>)>,
    },
    Score {
        levels: Vec<String>,
    },
}

#[derive(Debug, Clone)]
pub struct Question {
    pub name: String,
    pub instructions: Option<String>,
    pub kind: QuestionKind,
}

#[derive(Debug, Clone)]
pub struct ValidatedRequest {
    pub model: String,
    pub state: Value,
    pub questions: Vec<Question>,
}

/// Resolves the per-model System One configuration from the operator-owned
/// store settings. Unknown shapes fall back to the adapter defaults rather than
/// failing a request that the previous edge handled.
pub fn resolve_model_config(settings: Option<&Value>, model: &str) -> ModelConfig {
    let mut config = ModelConfig::default();
    let Some(root) = settings else { return config };
    // The store field already holds the System One section; also accept a
    // wrapper object when called with a broader settings document.
    let root = if root.get("models").is_some()
        || root.get("default").is_some()
        || root.get("model").is_some()
    {
        root
    } else {
        let Some(section) = root
            .get("systemOne")
            .or_else(|| root.get("systemone"))
            .or_else(|| root.get("system_one"))
        else {
            return config;
        };
        section
    };
    let entry = root
        .get("models")
        .and_then(Value::as_object)
        .and_then(|models| models.get(model))
        .or_else(|| root.get("default"))
        .or_else(|| root.get("model"));
    let Some(entry) = entry.and_then(Value::as_object) else {
        return config;
    };
    if let Some(enabled) = entry.get("enabled").and_then(Value::as_bool) {
        config.enabled = enabled;
    }
    if let Some(mode) = entry.get("mode").and_then(Value::as_str) {
        config.mode = if mode.eq_ignore_ascii_case("native") {
            Mode::Native
        } else {
            Mode::Adapter
        };
    }
    if let Some(upstream) = entry.get("upstreamModel").and_then(Value::as_str) {
        let upstream = upstream.trim();
        if !upstream.is_empty() {
            config.upstream_model = Some(upstream.to_owned());
        }
    }
    if let Some(types) = entry.get("questionTypes").and_then(Value::as_array) {
        let types = types
            .iter()
            .filter_map(Value::as_str)
            .filter(|kind| matches!(*kind, "noul" | "choice" | "score"))
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if !types.is_empty() {
            config.question_types = types;
        }
    }
    if let Some(max) = entry.get("maxQuestions").and_then(Value::as_u64) {
        config.max_questions = (max as usize).clamp(1, 400);
    }
    config
}

fn unknown_field(
    object: &Map<String, Value>,
    allowed: &[&str],
    param: &str,
) -> Option<ContractError> {
    object
        .keys()
        .find(|key| !allowed.contains(&key.as_str()))
        .map(|key| {
            ContractError::bad(
                "unsupported_parameter",
                Some(&format!("{param}.{key}")),
                format!("Parameter `{key}` is not supported by this deployment."),
            )
        })
}

pub fn validate_request(
    body: &Value,
    config: &ModelConfig,
) -> Result<ValidatedRequest, ContractError> {
    if !config.enabled {
        return Err(ContractError {
            status: StatusCode::NOT_FOUND,
            code: "systemone_disabled".to_owned(),
            param: None,
            message: "System One is disabled for this model.".to_owned(),
        });
    }
    let Some(object) = body.as_object() else {
        return Err(ContractError::bad(
            "invalid_request_error",
            None,
            "The request body must be a JSON object.",
        ));
    };
    if let Some(error) = unknown_field(object, &["model", "state", "questions"], "") {
        return Err(ContractError::bad(
            "unsupported_parameter",
            Some(
                error
                    .param
                    .as_deref()
                    .unwrap_or_default()
                    .trim_start_matches('.'),
            ),
            error.message,
        ));
    }
    let Some(model) = object.get("model").and_then(Value::as_str) else {
        return Err(ContractError::bad(
            "invalid_request_error",
            Some("model"),
            "`model` must be a non-empty string.",
        ));
    };
    let model = model.trim();
    if model.is_empty() {
        return Err(ContractError::bad(
            "invalid_request_error",
            Some("model"),
            "`model` must be a non-empty string.",
        ));
    }
    let Some(state) = object.get("state") else {
        return Err(ContractError::bad(
            "invalid_request_error",
            Some("state"),
            "`state` is required and may be a string, object or array.",
        ));
    };
    if !matches!(state, Value::String(_) | Value::Object(_) | Value::Array(_)) {
        return Err(ContractError::bad(
            "invalid_request_error",
            Some("state"),
            "`state` must be a string, object or array.",
        ));
    }
    let Some(questions) = object.get("questions").and_then(Value::as_object) else {
        return Err(ContractError::bad(
            "invalid_request_error",
            Some("questions"),
            "`questions` must be a non-empty object keyed by question name.",
        ));
    };
    if questions.is_empty() {
        return Err(ContractError::bad(
            "invalid_request_error",
            Some("questions"),
            "`questions` must be a non-empty object keyed by question name.",
        ));
    }
    if questions.len() > config.max_questions {
        return Err(ContractError::bad(
            "too_many_questions",
            Some("questions"),
            format!(
                "At most {} questions are accepted for this model.",
                config.max_questions
            ),
        ));
    }

    let mut parsed = Vec::with_capacity(questions.len());
    for (name, question) in questions {
        parsed.push(validate_question(name, question, config)?);
    }

    Ok(ValidatedRequest {
        model: model.to_owned(),
        state: state.clone(),
        questions: parsed,
    })
}

fn validate_question(
    name: &str,
    question: &Value,
    config: &ModelConfig,
) -> Result<Question, ContractError> {
    let Some(question) = question.as_object() else {
        return Err(ContractError::bad(
            "invalid_request_error",
            Some(&format!("questions.{name}")),
            "Each question must be an object.",
        ));
    };
    let Some(kind) = question.get("type").and_then(Value::as_str) else {
        return Err(ContractError::bad(
            "invalid_request_error",
            Some(&format!("questions.{name}.type")),
            "Each question needs a `type`.",
        ));
    };
    if !config.question_types.iter().any(|allowed| allowed == kind) {
        return Err(ContractError::bad(
            "unsupported_question_type",
            Some(&format!("questions.{name}.type")),
            "Question type not supported by this model.",
        ));
    }
    if let Some(error) = unknown_field(
        question,
        &["type", "instructions", "criteria"],
        &format!("questions.{name}"),
    ) {
        return Err(error);
    }
    let instructions = question
        .get("instructions")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    if instructions.is_none() && kind == "noul" {
        return Err(ContractError::bad(
            "invalid_request_error",
            Some(&format!("questions.{name}.instructions")),
            "A noul question needs `instructions`.",
        ));
    }

    let typed = match kind {
        "noul" => {
            let criteria = match question.get("criteria") {
                None => None,
                Some(Value::Object(criteria)) => {
                    for key in criteria.keys() {
                        if key != "true" && key != "false" {
                            return Err(ContractError::bad(
                                "unsupported_parameter",
                                Some(&format!("questions.{name}.criteria.{key}")),
                                "noul criteria only accepts `true` and `false`.",
                            ));
                        }
                    }
                    let read = |key: &str| {
                        criteria
                            .get(key)
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                            .map(str::to_owned)
                    };
                    Some((read("true"), read("false")))
                }
                Some(_) => {
                    return Err(ContractError::bad(
                        "invalid_request_error",
                        Some(&format!("questions.{name}.criteria")),
                        "noul criteria must be an object.",
                    ));
                }
            };
            QuestionKind::Noul { criteria }
        }
        "choice" => {
            let Some(criteria) = question.get("criteria").and_then(Value::as_object) else {
                return Err(ContractError::bad(
                    "invalid_request_error",
                    Some(&format!("questions.{name}.criteria")),
                    "A choice question needs a `criteria` object of label → description.",
                ));
            };
            if !(2..=MAX_CHOICES).contains(&criteria.len()) {
                return Err(ContractError::bad(
                    "invalid_request_error",
                    Some(&format!("questions.{name}.criteria")),
                    format!("A choice question needs 2 to {MAX_CHOICES} choices."),
                ));
            }
            let mut choices = Vec::with_capacity(criteria.len());
            for (label, description) in criteria {
                if label.trim().is_empty() {
                    return Err(ContractError::bad(
                        "invalid_request_error",
                        Some(&format!("questions.{name}.criteria")),
                        "Choice labels must be non-empty.",
                    ));
                }
                if !description.is_string() {
                    return Err(ContractError::bad(
                        "invalid_request_error",
                        Some(&format!("questions.{name}.criteria.{label}")),
                        "Choice descriptions must be strings.",
                    ));
                }
                let description = description
                    .as_str()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned);
                choices.push((label.clone(), description));
            }
            QuestionKind::Choice { choices }
        }
        "score" => {
            let Some(criteria) = question.get("criteria").and_then(Value::as_array) else {
                return Err(ContractError::bad(
                    "invalid_request_error",
                    Some(&format!("questions.{name}.criteria")),
                    "A score question needs an ordered `criteria` array of levels.",
                ));
            };
            if !(2..=MAX_SCORE_LEVELS).contains(&criteria.len()) {
                return Err(ContractError::bad(
                    "invalid_request_error",
                    Some(&format!("questions.{name}.criteria")),
                    format!("A score question needs 2 to {MAX_SCORE_LEVELS} levels."),
                ));
            }
            let mut levels = Vec::with_capacity(criteria.len());
            for level in criteria {
                let Some(level) = level
                    .as_str()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                else {
                    return Err(ContractError::bad(
                        "invalid_request_error",
                        Some(&format!("questions.{name}.criteria")),
                        "Score levels must be non-empty strings.",
                    ));
                };
                levels.push(level.to_owned());
            }
            QuestionKind::Score { levels }
        }
        _ => unreachable!("question type was checked against the model profile"),
    };

    Ok(Question {
        name: name.to_owned(),
        instructions,
        kind: typed,
    })
}

fn synthesized_instructions(question: &Question) -> String {
    match &question.kind {
        QuestionKind::Noul { .. } => String::new(),
        QuestionKind::Choice { choices } => format!(
            "Choose exactly one of: {}.",
            choices
                .iter()
                .map(|(label, _)| label.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ),
        QuestionKind::Score { levels } => format!(
            "Place the input on this ordered scale, lowest first: {}.",
            levels.join(", ")
        ),
    }
}

/// Maps a validated System One request onto the OpenAI Decisions contract.
/// `state` objects and arrays are preserved as JSON evidence in a text part.
pub fn to_decisions(request: &ValidatedRequest) -> Value {
    let input = match &request.state {
        Value::String(value) => Value::String(value.clone()),
        other => Value::String(serde_json::to_string(other).unwrap_or_else(|_| "null".to_owned())),
    };
    let questions = request
        .questions
        .iter()
        .map(|question| {
            let instructions = question
                .instructions
                .clone()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| synthesized_instructions(question));
            match &question.kind {
                QuestionKind::Noul { criteria } => {
                    let mut value = json!({
                        "type": "predicate",
                        "name": question.name,
                        "instructions": instructions,
                    });
                    if let Some((when_true, when_false)) = criteria {
                        let mut map = Map::new();
                        if let Some(when_true) = when_true {
                            map.insert("true".to_owned(), Value::String(when_true.clone()));
                        }
                        if let Some(when_false) = when_false {
                            map.insert("false".to_owned(), Value::String(when_false.clone()));
                        }
                        if !map.is_empty() {
                            value["criteria"] = Value::Object(map);
                        }
                    }
                    value
                }
                QuestionKind::Choice { choices } => json!({
                    "type": "choice",
                    "name": question.name,
                    "instructions": instructions,
                    "choices": choices
                        .iter()
                        .map(|(value, description)| match description {
                            Some(description) => json!({"value": value, "description": description}),
                            None => json!({"value": value}),
                        })
                        .collect::<Vec<_>>(),
                }),
                QuestionKind::Score { levels } => json!({
                    "type": "score",
                    "name": question.name,
                    "instructions": instructions,
                    "levels": levels.iter().map(|label| json!({"label": label})).collect::<Vec<_>>(),
                }),
            }
        })
        .collect::<Vec<_>>();
    json!({
        "model": request.model,
        "input": input,
        "questions": questions,
    })
}

fn finite_probability(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && (0.0..=1.0).contains(value))
}

fn close_enough(left: f64, right: f64) -> bool {
    (left - right).abs() <= DISTRIBUTION_TOLERANCE
}

/// Validates one System One answer against the question that produced it.
/// Missing, extra or out-of-range values are contract failures, not a negative
/// decision, so callers turn them into a 502 instead of guessing.
pub fn validate_answer(question: &Question, answer: &Value) -> Result<(), ContractError> {
    let Some(answer) = answer.as_object() else {
        return Err(ContractError::upstream(format!(
            "Answer `{}` is not an object.",
            question.name
        )));
    };
    let Some(kind) = answer.get("type").and_then(Value::as_str) else {
        return Err(ContractError::upstream(format!(
            "Answer `{}` has no type.",
            question.name
        )));
    };
    if kind == "refusal" || kind == "error" {
        return Err(ContractError::refused(
            Some(&format!("questions.{}", question.name)),
            answer
                .get("message")
                .or_else(|| answer.get("reason"))
                .and_then(Value::as_str)
                .unwrap_or("The model refused this question."),
        ));
    }
    match (&question.kind, kind) {
        (QuestionKind::Noul { .. }, "noul") => {
            if finite_probability(answer.get("noul")).is_none() {
                return Err(ContractError::upstream(format!(
                    "Answer `{}` has an invalid noul probability.",
                    question.name
                )));
            }
        }
        (QuestionKind::Choice { choices }, "choice") => {
            let Some(choice) = answer.get("choice").and_then(Value::as_str) else {
                return Err(ContractError::upstream(format!(
                    "Answer `{}` has no choice.",
                    question.name
                )));
            };
            if !choices.iter().any(|(label, _)| label == choice) {
                return Err(ContractError::upstream(format!(
                    "Answer `{}` chose a value outside its criteria.",
                    question.name
                )));
            }
            finite_probability(answer.get("confidence")).ok_or_else(|| {
                ContractError::upstream(format!(
                    "Answer `{}` has an invalid confidence.",
                    question.name
                ))
            })?;
            let Some(probabilities) = answer.get("probabilities").and_then(Value::as_object) else {
                return Err(ContractError::upstream(format!(
                    "Answer `{}` has no probability distribution.",
                    question.name
                )));
            };
            let mut sum = 0.0;
            for (label, _) in choices {
                let Some(probability) = finite_probability(probabilities.get(label)) else {
                    return Err(ContractError::upstream(format!(
                        "Answer `{}` is missing a probability for `{label}`.",
                        question.name
                    )));
                };
                sum += probability;
            }
            if !close_enough(sum, 1.0) {
                return Err(ContractError::upstream(format!(
                    "Answer `{}` probabilities do not sum to 1.",
                    question.name
                )));
            }
        }
        (QuestionKind::Score { levels }, "score") => {
            let Some(score) = answer.get("score").and_then(Value::as_f64) else {
                return Err(ContractError::upstream(format!(
                    "Answer `{}` has no numeric score.",
                    question.name
                )));
            };
            finite_probability(answer.get("confidence")).ok_or_else(|| {
                ContractError::upstream(format!(
                    "Answer `{}` has an invalid confidence.",
                    question.name
                ))
            })?;
            let Some(probabilities) = answer.get("probabilities").and_then(Value::as_object) else {
                return Err(ContractError::upstream(format!(
                    "Answer `{}` has no probability distribution.",
                    question.name
                )));
            };
            let mut sum = 0.0;
            let mut expected = 0.0;
            for (index, _) in levels.iter().enumerate() {
                let key = index.to_string();
                let Some(probability) = finite_probability(probabilities.get(&key)) else {
                    return Err(ContractError::upstream(format!(
                        "Answer `{}` is missing a probability for level {key}.",
                        question.name
                    )));
                };
                sum += probability;
                expected += index as f64 * probability;
            }
            if !close_enough(sum, 1.0) {
                return Err(ContractError::upstream(format!(
                    "Answer `{}` probabilities do not sum to 1.",
                    question.name
                )));
            }
            if (score - expected).abs() > DISTRIBUTION_TOLERANCE {
                return Err(ContractError::upstream(format!(
                    "Answer `{}` score is not the probability-weighted level index.",
                    question.name
                )));
            }
            if !(0.0..=(levels.len() - 1) as f64 + DISTRIBUTION_TOLERANCE).contains(&score) {
                return Err(ContractError::upstream(format!(
                    "Answer `{}` score is outside the declared levels.",
                    question.name
                )));
            }
        }
        _ => {
            return Err(ContractError::upstream(format!(
                "Answer `{}` does not match its question type.",
                question.name
            )));
        }
    }
    Ok(())
}

/// Validates a native System One response. Every requested question must be
/// answered exactly once; the relay keeps any additional extension fields.
pub fn validate_native_response(
    request: &ValidatedRequest,
    response: &Value,
) -> Result<(), ContractError> {
    let Some(answers) = response.get("answers").and_then(Value::as_object) else {
        return Err(ContractError::upstream(
            "The upstream response has no answers object.",
        ));
    };
    for question in &request.questions {
        let Some(answer) = answers.get(&question.name) else {
            return Err(ContractError::upstream(format!(
                "The upstream response is missing answer `{}`.",
                question.name
            )));
        };
        validate_answer(question, answer)?;
    }
    for name in answers.keys() {
        if !request
            .questions
            .iter()
            .any(|question| &question.name == name)
        {
            return Err(ContractError::upstream(format!(
                "The upstream response contains an unknown answer `{name}`."
            )));
        }
    }
    Ok(())
}

/// Maps a validated Decisions response onto the System One response shape.
pub fn decisions_to_systemone(
    request: &ValidatedRequest,
    response: &Value,
) -> Result<Value, ContractError> {
    let Some(answers) = response.get("answers").and_then(Value::as_array) else {
        return Err(ContractError::upstream(
            "The upstream response has no answers array.",
        ));
    };
    if answers.len() != request.questions.len() {
        return Err(ContractError::upstream(
            "The upstream response does not answer every question exactly once.",
        ));
    }
    let mut mapped = Map::new();
    for question in &request.questions {
        let Some(answer) = answers.iter().find(|answer| {
            answer.get("name").and_then(Value::as_str) == Some(question.name.as_str())
        }) else {
            return Err(ContractError::upstream(format!(
                "The upstream response is missing answer `{}`.",
                question.name
            )));
        };
        let kind = answer
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if kind == "refusal" || kind == "error" {
            return Err(ContractError::refused(
                Some(&format!("questions.{}", question.name)),
                answer
                    .get("message")
                    .or_else(|| answer.get("reason"))
                    .and_then(Value::as_str)
                    .unwrap_or("The model refused this question."),
            ));
        }
        let translated = match &question.kind {
            QuestionKind::Noul { .. } => {
                if kind != "predicate" {
                    return Err(ContractError::upstream(format!(
                        "Answer `{}` has the wrong type.",
                        question.name
                    )));
                }
                let noul = finite_probability(answer.get("probability")).ok_or_else(|| {
                    ContractError::upstream(format!(
                        "Answer `{}` has an invalid probability.",
                        question.name
                    ))
                })?;
                json!({"type": "noul", "noul": noul})
            }
            QuestionKind::Choice { choices } => {
                if kind != "choice" {
                    return Err(ContractError::upstream(format!(
                        "Answer `{}` has the wrong type.",
                        question.name
                    )));
                }
                let choice = answer
                    .get("choice")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        ContractError::upstream(format!(
                            "Answer `{}` has no choice.",
                            question.name
                        ))
                    })?;
                if !choices.iter().any(|(label, _)| label == choice) {
                    return Err(ContractError::upstream(format!(
                        "Answer `{}` chose a value outside its criteria.",
                        question.name
                    )));
                }
                let confidence = finite_probability(answer.get("confidence")).ok_or_else(|| {
                    ContractError::upstream(format!(
                        "Answer `{}` has an invalid confidence.",
                        question.name
                    ))
                })?;
                let Some(probabilities) = answer.get("probabilities").and_then(Value::as_array)
                else {
                    return Err(ContractError::upstream(format!(
                        "Answer `{}` has no probability distribution.",
                        question.name
                    )));
                };
                let by_value = probabilities
                    .iter()
                    .filter_map(|entry| {
                        let value = entry.get("value").and_then(Value::as_str)?;
                        let probability = finite_probability(entry.get("probability"))?;
                        Some((value.to_owned(), probability))
                    })
                    .collect::<std::collections::HashMap<_, _>>();
                let mut distribution = Map::new();
                let mut sum = 0.0;
                for (label, _) in choices {
                    let Some(probability) = by_value.get(label).copied() else {
                        return Err(ContractError::upstream(format!(
                            "Answer `{}` is missing a probability for `{label}`.",
                            question.name
                        )));
                    };
                    sum += probability;
                    distribution.insert(label.clone(), json!(probability));
                }
                if !close_enough(sum, 1.0) {
                    return Err(ContractError::upstream(format!(
                        "Answer `{}` probabilities do not sum to 1.",
                        question.name
                    )));
                }
                json!({
                    "type": "choice",
                    "choice": choice,
                    "probabilities": distribution,
                    "confidence": confidence,
                })
            }
            QuestionKind::Score { levels } => {
                if kind != "score" {
                    return Err(ContractError::upstream(format!(
                        "Answer `{}` has the wrong type.",
                        question.name
                    )));
                }
                let score = answer.get("score").and_then(Value::as_f64).ok_or_else(|| {
                    ContractError::upstream(format!(
                        "Answer `{}` has no numeric score.",
                        question.name
                    ))
                })?;
                let confidence = finite_probability(answer.get("confidence")).ok_or_else(|| {
                    ContractError::upstream(format!(
                        "Answer `{}` has an invalid confidence.",
                        question.name
                    ))
                })?;
                let Some(probabilities) = answer.get("probabilities").and_then(Value::as_array)
                else {
                    return Err(ContractError::upstream(format!(
                        "Answer `{}` has no probability distribution.",
                        question.name
                    )));
                };
                let by_value = probabilities
                    .iter()
                    .filter_map(|entry| {
                        let value = entry.get("value")?;
                        let index = value
                            .as_u64()
                            .map(|value| value as usize)
                            .or_else(|| value.as_str().and_then(|value| value.parse().ok()))?;
                        let probability = finite_probability(entry.get("probability"))?;
                        Some((index, probability))
                    })
                    .collect::<std::collections::HashMap<_, _>>();
                let mut distribution = Map::new();
                let mut legend = Map::new();
                let mut sum = 0.0;
                let mut expected = 0.0;
                for (index, label) in levels.iter().enumerate() {
                    let Some(probability) = by_value.get(&index).copied() else {
                        return Err(ContractError::upstream(format!(
                            "Answer `{}` is missing a probability for level {index}.",
                            question.name
                        )));
                    };
                    sum += probability;
                    expected += index as f64 * probability;
                    distribution.insert(index.to_string(), json!(probability));
                    legend.insert(index.to_string(), json!(label));
                }
                if !close_enough(sum, 1.0) {
                    return Err(ContractError::upstream(format!(
                        "Answer `{}` probabilities do not sum to 1.",
                        question.name
                    )));
                }
                if (score - expected).abs() > DISTRIBUTION_TOLERANCE {
                    return Err(ContractError::upstream(format!(
                        "Answer `{}` score is not the probability-weighted level index.",
                        question.name
                    )));
                }
                json!({
                    "type": "score",
                    "score": score,
                    "legend": legend,
                    "probabilities": distribution,
                    "confidence": confidence,
                })
            }
        };
        mapped.insert(question.name.clone(), translated);
    }
    let mut value = json!({
        "model": response
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or(request.model.as_str()),
        "answers": mapped,
    });
    if let Some(usage) = response.get("usage") {
        value["usage"] = usage.clone();
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> ModelConfig {
        ModelConfig::default()
    }

    fn sample() -> Value {
        json!({
            "model": "local-alias-decision",
            "state": {"tool": "read", "result": "File not found"},
            "questions": {
                "retry": {"type": "noul", "instructions": "Can a retry fix this error?"},
                "next": {"type": "choice", "criteria": {
                    "search": "Find the correct path",
                    "ask": "Ask for missing information"}},
                "severity": {"type": "score", "criteria": ["minor", "moderate", "blocking"]}
            }
        })
    }

    #[test]
    fn accepts_the_specification_example() {
        let request = validate_request(&sample(), &config()).unwrap();
        assert_eq!(request.questions.len(), 3);
        assert_eq!(request.model, "local-alias-decision");
    }

    #[test]
    fn preserves_state_shapes() {
        for state in [json!(""), json!({}), json!([]), json!([1, {"a": true}])] {
            let mut body = sample();
            body["state"] = state.clone();
            if state == json!("") {
                assert!(validate_request(&body, &config()).is_ok());
            } else {
                assert!(validate_request(&body, &config()).is_ok(), "state {state}");
            }
        }
    }

    #[test]
    fn rejects_unsupported_question_type_with_param() {
        let mut body = sample();
        body["questions"]["box"] = json!({"type": "box", "instructions": "locate"});
        let error = validate_request(&body, &config()).unwrap_err();
        assert_eq!(error.code, "unsupported_question_type");
        assert_eq!(error.param.as_deref(), Some("questions.box.type"));
    }

    #[test]
    fn rejects_missing_model_and_questions() {
        for (mutate, param) in [
            (json!({"model": null}), "model"),
            (json!({"questions": {}}), "questions"),
            (json!({"state": 4}), "state"),
        ] {
            let mut body = sample();
            for (key, value) in mutate.as_object().unwrap() {
                body[key] = value.clone();
            }
            let error = validate_request(&body, &config()).unwrap_err();
            assert_eq!(error.param.as_deref(), Some(param));
        }
    }

    #[test]
    fn rejects_p1_and_unknown_parameters() {
        let mut body = sample();
        body["assets"] = json!({"img": {"type": "image"}});
        assert_eq!(
            validate_request(&body, &config()).unwrap_err().code,
            "unsupported_parameter"
        );
        let mut body = sample();
        body["stream"] = json!(true);
        assert_eq!(
            validate_request(&body, &config())
                .unwrap_err()
                .param
                .as_deref(),
            Some("stream")
        );
    }

    #[test]
    fn rejects_choice_and_score_bounds() {
        let mut body = sample();
        body["questions"]["next"] = json!({"type": "choice", "criteria": {"only": "one"}});
        assert!(validate_request(&body, &config()).is_err());
        let mut body = sample();
        body["questions"]["severity"] = json!({"type": "score", "criteria": ["one"]});
        assert!(validate_request(&body, &config()).is_err());
    }

    #[test]
    fn maps_to_decisions_and_back() {
        let request = validate_request(&sample(), &config()).unwrap();
        let decisions = to_decisions(&request);
        let by_name = |name: &str| {
            decisions["questions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|question| question["name"] == name)
                .cloned()
                .unwrap()
        };
        assert_eq!(by_name("retry")["type"], "predicate");
        assert_eq!(by_name("next")["type"], "choice");
        assert_eq!(by_name("severity")["levels"][1]["label"], "moderate");
        assert!(
            decisions["input"]
                .as_str()
                .unwrap()
                .contains("File not found")
        );

        let response = json!({
            "model": "local-decision-model",
            "answers": [
                {"type": "predicate", "name": "retry", "probability": 0.12},
                {"type": "choice", "name": "next", "choice": "search",
                 "probabilities": [{"value": "search", "probability": 0.91},
                                   {"value": "ask", "probability": 0.09}],
                 "confidence": 0.91},
                {"type": "score", "name": "severity", "score": 1.25,
                 "probabilities": [{"value": 0, "probability": 0.10},
                                   {"value": 1, "probability": 0.55},
                                   {"value": 2, "probability": 0.35}],
                 "confidence": 0.70}
            ],
            "usage": {"input_tokens": 145, "output_tokens": 12}
        });
        let mapped = decisions_to_systemone(&request, &response).unwrap();
        assert_eq!(mapped["answers"]["retry"]["noul"], 0.12);
        assert_eq!(mapped["answers"]["next"]["choice"], "search");
        assert_eq!(mapped["answers"]["next"]["probabilities"]["ask"], 0.09);
        assert_eq!(mapped["answers"]["severity"]["score"], 1.25);
        assert_eq!(mapped["answers"]["severity"]["legend"]["2"], "blocking");
        assert_eq!(mapped["usage"]["input_tokens"], 145);
    }

    #[test]
    fn rejects_bad_probability_distributions() {
        let request = validate_request(&sample(), &config()).unwrap();
        let response = json!({"answers": [
            {"type": "predicate", "name": "retry", "probability": 1.4},
            {"type": "choice", "name": "next", "choice": "search",
             "probabilities": [{"value": "search", "probability": 0.5},
                               {"value": "ask", "probability": 0.1}], "confidence": 0.5},
            {"type": "score", "name": "severity", "score": 0.0,
             "probabilities": [{"value": 0, "probability": 0.5},
                               {"value": 1, "probability": 0.5},
                               {"value": 2, "probability": 0.5}], "confidence": 0.5}
        ]});
        assert_eq!(
            decisions_to_systemone(&request, &response)
                .unwrap_err()
                .code,
            "invalid_upstream_response"
        );
    }

    #[test]
    fn refusal_is_atomic() {
        let request = validate_request(&sample(), &config()).unwrap();
        let response = json!({"answers": [
            {"type": "predicate", "name": "retry", "probability": 0.2},
            {"type": "refusal", "name": "next", "message": "not enough context"},
            {"type": "score", "name": "severity", "score": 0.0,
             "probabilities": [{"value": 0, "probability": 1.0},
                               {"value": 1, "probability": 0.0},
                               {"value": 2, "probability": 0.0}], "confidence": 1.0}
        ]});
        let error = decisions_to_systemone(&request, &response).unwrap_err();
        assert_eq!(error.status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(error.code, "refused");
    }

    #[test]
    fn score_without_distribution_is_rejected() {
        // local-alias-decision currently returns only score + confidence. System One
        // requires legend and per-level probabilities, so this must not be
        // converted into an invented distribution.
        let request = validate_request(&sample(), &config()).unwrap();
        let response = json!({"answers": [
            {"type": "predicate", "name": "retry", "probability": 0.2},
            {"type": "choice", "name": "next", "choice": "search",
             "probabilities": [{"value": "search", "probability": 1.0},
                               {"value": "ask", "probability": 0.0}], "confidence": 1.0},
            {"type": "score", "name": "severity", "score": 0.1, "confidence": 0.8}
        ]});
        let error = decisions_to_systemone(&request, &response).unwrap_err();
        assert_eq!(error.code, "invalid_upstream_response");
    }

    #[test]
    fn config_is_per_model_and_can_disable() {
        let settings = json!({"systemOne": {"models": {
            "native-decision": {"mode": "native", "maxQuestions": 4},
            "off": {"enabled": false}
        }}});
        let native = resolve_model_config(Some(&settings), "native-decision");
        assert_eq!(native.mode, Mode::Native);
        assert_eq!(native.max_questions, 4);
        assert!(!resolve_model_config(Some(&settings), "off").enabled);
        assert_eq!(
            resolve_model_config(Some(&settings), "other").mode,
            Mode::Adapter
        );
    }
}
