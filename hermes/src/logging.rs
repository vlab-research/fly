//! Log output: one JSON object per line, no ANSI, level from `RUST_LOG`.
//!
//! Call sites log ids and kinds as fields, never webhook bodies. Values taken
//! from a webhook go through [`label`] so a malformed payload cannot smuggle
//! free text (a name, a number, a message) into a field.

use serde_json::Value;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::EnvFilter;

const DEFAULT_FILTER: &str = "hermes=info";
const MAX_LABEL_LEN: usize = 64;

/// A webhook-derived value that looks like an id or a Meta enum
/// (`page`, `messages`, a numeric id): lowercase alphanumerics, `_`, `-`, `.`,
/// at most 64 characters. Anything else (a name, a sentence, a number with
/// punctuation) becomes `"invalid"`, so a malformed payload cannot put free text
/// in a field. A missing or non-string value is the empty string.
pub fn label(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).map(label_str).unwrap_or_default()
}

/// [`label`] for a string already in hand.
pub fn label_str(s: &str) -> String {
    let plain = s.len() <= MAX_LABEL_LEN
        && s.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '-' | '.'));
    if plain {
        s.to_string()
    } else if s.is_empty() {
        String::new()
    } else {
        "invalid".to_string()
    }
}

/// The filter from `RUST_LOG`, or `hermes=info` when unset or unparseable.
pub fn env_filter() -> EnvFilter {
    EnvFilter::try_from_default_env().unwrap_or_else(|_| DEFAULT_FILTER.into())
}

/// The process-wide subscriber: flat JSON lines on stdout.
pub fn init() {
    tracing::subscriber::set_global_default(subscriber(std::io::stdout, env_filter()))
        .expect("tracing subscriber is installed once");
}

/// The JSON subscriber over any writer, so tests exercise the production format.
pub fn subscriber<W>(writer: W, filter: EnvFilter) -> impl tracing::Subscriber + Send + Sync
where
    W: for<'a> MakeWriter<'a> + Send + Sync + 'static,
{
    tracing_subscriber::fmt()
        .json()
        .flatten_event(true)
        .with_ansi(false)
        .with_target(false)
        .with_current_span(false)
        .with_span_list(false)
        .with_env_filter(filter)
        .with_writer(writer)
        .finish()
}

#[cfg(test)]
mod tests {
    use super::label;
    use serde_json::json;

    #[test]
    fn label_keeps_ids_and_replaces_free_text() {
        assert_eq!(
            label(Some(&json!("whatsapp_business_account"))),
            "whatsapp_business_account"
        );
        assert_eq!(label(Some(&json!("109876543210"))), "109876543210");
        assert_eq!(label(Some(&json!("Jane Doe +234 801"))), "invalid");
        assert_eq!(label(Some(&json!("jane"))), "jane");
        assert_eq!(label(Some(&json!(5))), "");
        assert_eq!(label(None), "");
        assert_eq!(label(Some(&json!("x".repeat(200)))), "invalid");
    }
}
