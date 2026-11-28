//! Operator-set billed rates for member requests.
//!
//! The control plane owns `settings.modelBilling` and `settings.offPeak`. The
//! edge only reads them so the cost it reports to a client matches what the
//! dashboard charges. This mirrors `src/model-pricing.ts` and
//! `src/off-peak.ts`: catalog prices are never consulted here, because a
//! reported cost is only meaningful when an operator configured one.

use chrono::{Datelike, Timelike};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct BillingRate {
    pub input_per_1m: f64,
    pub cached_input_per_1m: f64,
    pub output_per_1m: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct BilledEntry {
    standard: BillingRate,
    off_peak: Option<BillingRate>,
}

fn price(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
}

fn parse_rate(value: &Value) -> Option<BillingRate> {
    let input_per_1m = price(value.get("inputPer1M"))?;
    let output_per_1m = price(value.get("outputPer1M"))?;
    let cached_input_per_1m = price(value.get("cachedInputPer1M")).unwrap_or(input_per_1m);
    Some(BillingRate {
        input_per_1m,
        cached_input_per_1m,
        output_per_1m,
    })
}

/// An entry without a usable off-peak rate is rejected as a whole, exactly as
/// the control plane rejects it when the operator saves the model.
fn parse_entry(value: &Value) -> Option<BilledEntry> {
    let standard = parse_rate(value)?;
    let off_peak = match value.get("offPeak") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) if map.is_empty() => None,
        Some(value) => Some(parse_rate(value)?),
    };
    Some(BilledEntry {
        standard,
        off_peak,
    })
}

/// `-2026`, `-2026-10`, `-2026-10-27`, `-latest` and `:variant` belong to the
/// same billable model. A sibling such as `gpt-5.4-mini` must not inherit the
/// `gpt-5.4` rate.
fn variant_suffix(suffix: &str) -> bool {
    if let Some(tag) = suffix.strip_prefix(':') {
        return !tag.is_empty()
            && tag
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'));
    }
    if suffix.eq_ignore_ascii_case("-latest") {
        return true;
    }
    let Some(rest) = suffix.strip_prefix('-') else {
        return false;
    };
    let parts: Vec<&str> = rest.split('-').collect();
    if parts.is_empty() || parts.len() > 3 {
        return false;
    }
    let year = parts[0];
    if year.len() != 4 || !year.bytes().all(|byte| byte.is_ascii_digit()) {
        return false;
    }
    parts[1..].iter().all(|part| {
        part.len() == 2 && part.bytes().all(|byte| byte.is_ascii_digit())
    })
}

fn entry_for(billing: &serde_json::Map<String, Value>, model: &str) -> Option<BilledEntry> {
    // Parsing is cheap and entries are few, so resolve without a cache: a rate
    // change must apply to the very next request.
    let parse = parse_entry;
    if let Some(value) = billing.get(model) {
        return parse(value);
    }
    // A provider-qualified request may use a rate configured on the bare id.
    if let Some((_, bare)) = model.split_once('/')
        && let Some(value) = billing.get(bare)
    {
        return parse(value);
    }
    let mut matched: Option<(usize, BilledEntry)> = None;
    for (key, value) in billing {
        let Some(suffix) = model.strip_prefix(key.as_str()) else {
            continue;
        };
        if suffix.is_empty() || !variant_suffix(suffix) {
            continue;
        }
        let Some(entry) = parse(value) else {
            continue;
        };
        if matched.is_none_or(|(length, _)| key.len() > length) {
            matched = Some((key.len(), entry));
        }
    }
    matched.map(|(_, entry)| entry)
}

fn clock_minutes(value: &Value) -> Option<u32> {
    let raw = value.as_str()?.trim();
    let (hour, minute) = raw.split_once(':')?;
    if hour.is_empty() || hour.len() > 2 || minute.len() != 2 {
        return None;
    }
    let hour: u32 = hour.parse().ok()?;
    let minute: u32 = minute.parse().ok()?;
    (hour <= 23 && minute <= 59).then_some(hour * 60 + minute)
}

fn weekday_key(weekday: chrono::Weekday) -> &'static str {
    match weekday {
        chrono::Weekday::Mon => "mon",
        chrono::Weekday::Tue => "tue",
        chrono::Weekday::Wed => "wed",
        chrono::Weekday::Thu => "thu",
        chrono::Weekday::Fri => "fri",
        chrono::Weekday::Sat => "sat",
        chrono::Weekday::Sun => "sun",
    }
}

fn day_before(weekday: chrono::Weekday) -> chrono::Weekday {
    match weekday {
        chrono::Weekday::Mon => chrono::Weekday::Sun,
        chrono::Weekday::Tue => chrono::Weekday::Mon,
        chrono::Weekday::Wed => chrono::Weekday::Tue,
        chrono::Weekday::Thu => chrono::Weekday::Wed,
        chrono::Weekday::Fri => chrono::Weekday::Thu,
        chrono::Weekday::Sat => chrono::Weekday::Fri,
        chrono::Weekday::Sun => chrono::Weekday::Sat,
    }
}

/// Mirrors `isOffPeakAt`: an evening window belongs to its declared day and the
/// morning part to the following day.
fn is_off_peak(schedule: &Value, at_ms: i64) -> bool {
    if schedule.get("enabled") != Some(&Value::Bool(true)) {
        return false;
    }
    let Some(days) = schedule.get("days").and_then(Value::as_object) else {
        return false;
    };
    if days.is_empty() {
        return false;
    }
    let timezone = schedule
        .get("timezone")
        .and_then(Value::as_str)
        .unwrap_or("UTC");
    let Ok(timezone) = timezone.parse::<chrono_tz::Tz>() else {
        return false;
    };
    let Some(instant) = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(at_ms) else {
        return false;
    };
    let local = instant.with_timezone(&timezone);
    let minutes = local.hour() * 60 + local.minute();
    let today = weekday_key(local.weekday());
    let yesterday = weekday_key(day_before(local.weekday()));

    let windows = |day: &str| -> Vec<(u32, u32)> {
        days.get(day)
            .and_then(Value::as_array)
            .map(|windows| {
                windows
                    .iter()
                    .filter_map(|window| {
                        Some((
                            clock_minutes(window.get("start")?)?,
                            clock_minutes(window.get("end")?)?,
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default()
    };

    for (start, end) in windows(today) {
        if start < end {
            if minutes >= start && minutes < end {
                return true;
            }
        } else if minutes >= start {
            return true;
        }
    }
    windows(yesterday)
        .into_iter()
        .any(|(start, end)| start > end && minutes < end)
}

impl BillingRate {
    pub(super) fn cost(
        self,
        input: u64,
        cached: u64,
        cache_write: u64,
        output: u64,
    ) -> f64 {
        let cached = cached.min(input);
        let cache_write = cache_write.min(input.saturating_sub(cached));
        let uncached = input.saturating_sub(cached).saturating_sub(cache_write);
        (uncached as f64 / 1_000_000.0) * self.input_per_1m
            + (cached as f64 / 1_000_000.0) * self.cached_input_per_1m
            + (cache_write as f64 / 1_000_000.0) * self.input_per_1m
            + (output as f64 / 1_000_000.0) * self.output_per_1m
    }
}

/// Resolve the operator's rate for a requested model at `at_ms`.
///
/// Returns `None` when the operator did not configure that model, so the edge
/// never reports a catalog-based cost as if it were billed.
pub(super) fn resolve(
    billing: Option<&Value>,
    off_peak: Option<&Value>,
    model: &str,
    at_ms: i64,
) -> Option<BillingRate> {
    let model = model.trim();
    if model.is_empty() {
        return None;
    }
    let billing = billing?.as_object()?;
    let entry = entry_for(billing, model)?;
    if entry.off_peak.is_some()
        && off_peak.is_some_and(|schedule| is_off_peak(schedule, at_ms))
    {
        return entry.off_peak;
    }
    Some(entry.standard)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn billing() -> Value {
        json!({
            "gpt-5.6-sol": {"inputPer1M": 5.0, "cachedInputPer1M": 0.5, "outputPer1M": 30.0},
            "gpt-5.4": {
                "inputPer1M": 2.5,
                "outputPer1M": 15.0,
                "offPeak": {"inputPer1M": 1.0, "outputPer1M": 6.0}
            }
        })
    }

    #[test]
    fn resolves_exact_qualified_and_dated_ids() {
        let billing = billing();
        assert_eq!(
            resolve(Some(&billing), None, "gpt-5.6-sol", 0),
            Some(BillingRate {
                input_per_1m: 5.0,
                cached_input_per_1m: 0.5,
                output_per_1m: 30.0,
            })
        );
        assert!(resolve(Some(&billing), None, "openai/gpt-5.6-sol", 0).is_some());
        assert!(resolve(Some(&billing), None, "gpt-5.6-sol-2026-01-02", 0).is_some());
        assert!(resolve(Some(&billing), None, "gpt-5.6-sol:free", 0).is_some());
        assert!(resolve(Some(&billing), None, "gpt-5.6-sol-latest", 0).is_some());
    }

    #[test]
    fn siblings_do_not_inherit_a_rate() {
        let billing = billing();
        assert!(resolve(Some(&billing), None, "gpt-5.6-sol-mini", 0).is_none());
        assert!(resolve(Some(&billing), None, "gpt-5.4-mini", 0).is_none());
        assert!(resolve(Some(&billing), None, "gpt-5", 0).is_none());
    }

    #[test]
    fn invalid_off_peak_rejects_the_whole_entry() {
        let billing = json!({
            "model": {
                "inputPer1M": 1.0,
                "outputPer1M": 2.0,
                "offPeak": {"inputPer1M": "cheap"}
            }
        });
        assert!(resolve(Some(&billing), None, "model", 0).is_none());
    }

    #[test]
    fn off_peak_window_selects_the_discounted_rate() {
        // 2026-11-28 is a Saturday. UTC 02:00-06:00 is declared on Saturday,
        // so 03:00 UTC is inside it while 07:00 UTC is not.
        let schedule = json!({
            "enabled": true,
            "timezone": "UTC",
            "days": {"sat": [{"start": "02:00", "end": "06:00"}]}
        });
        let inside = chrono::DateTime::parse_from_rfc3339("2026-11-28T03:00:00Z")
            .unwrap()
            .timestamp_millis();
        let outside = chrono::DateTime::parse_from_rfc3339("2026-11-28T07:00:00Z")
            .unwrap()
            .timestamp_millis();
        let off = resolve(Some(&billing()), Some(&schedule), "gpt-5.4", inside).unwrap();
        let standard = resolve(Some(&billing()), Some(&schedule), "gpt-5.4", outside).unwrap();
        assert_eq!(off.input_per_1m, 1.0);
        assert_eq!(off.output_per_1m, 6.0);
        assert_eq!(standard.input_per_1m, 2.5);
    }

    #[test]
    fn overnight_window_belongs_to_the_declared_day() {
        // Friday 22:00-02:00: Friday 23:00 and Saturday 01:00 are inside.
        let schedule = json!({
            "enabled": true,
            "timezone": "UTC",
            "days": {"fri": [{"start": "22:00", "end": "02:00"}]}
        });
        let friday = chrono::DateTime::parse_from_rfc3339("2026-11-27T23:00:00Z")
            .unwrap()
            .timestamp_millis();
        let saturday = chrono::DateTime::parse_from_rfc3339("2026-11-28T01:00:00Z")
            .unwrap()
            .timestamp_millis();
        assert!(is_off_peak(&schedule, friday));
        assert!(is_off_peak(&schedule, saturday));
        let later = chrono::DateTime::parse_from_rfc3339("2026-11-28T03:00:00Z")
            .unwrap()
            .timestamp_millis();
        assert!(!is_off_peak(&schedule, later));
    }

    #[test]
    fn cost_splits_cached_and_cache_write_tokens() {
        let rate = BillingRate {
            input_per_1m: 10.0,
            cached_input_per_1m: 1.0,
            output_per_1m: 20.0,
        };
        // 1M input: 400k cached, 100k cache-write (billed at input rate), 500k
        // uncached; plus 100k output.
        let cost = rate.cost(1_000_000, 400_000, 100_000, 100_000);
        assert!((cost - (0.5 * 10.0 + 0.4 * 1.0 + 0.1 * 10.0 + 0.1 * 20.0)).abs() < 1e-9);
    }
}
