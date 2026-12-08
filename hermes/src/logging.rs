//! Log output: one JSON object per line, no ANSI, level from `RUST_LOG`.
//!
//! Call sites log ids and kinds as fields, never webhook bodies. Values taken
//! from a webhook go through [`label`] so a malformed payload cannot smuggle
//! free text (a name, a number, a message) into a field.

use serde_json::{Map, Value};
use tracing::field::{Field, Visit};
use tracing::{Event, Level};
use tracing_subscriber::fmt::format::Writer;
use tracing_subscriber::fmt::time::{FormatTime, SystemTime};
use tracing_subscriber::fmt::{FmtContext, FormatEvent, FormatFields, MakeWriter};
use tracing_subscriber::registry::LookupSpan;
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
        .event_format(FlatJson)
        .with_env_filter(filter)
        .with_writer(writer)
        .finish()
}

/// One line per event: `ts`, `level`, `service`, `msg`, then the event's fields
/// flat. Levels are lowercase and `trace` is reported as `debug`, the four the
/// Fly logging standard allows. A field named like a standard key is shadowed by
/// the standard key.
struct FlatJson;

impl<S, N> FormatEvent<S, N> for FlatJson
where
    S: tracing::Subscriber + for<'a> LookupSpan<'a>,
    N: for<'a> FormatFields<'a> + 'static,
{
    fn format_event(
        &self,
        _ctx: &FmtContext<'_, S, N>,
        mut writer: Writer<'_>,
        event: &Event<'_>,
    ) -> std::fmt::Result {
        let mut fields = Map::new();
        event.record(&mut Collect(&mut fields));

        let mut ts = String::new();
        SystemTime.format_time(&mut Writer::new(&mut ts))?;
        ts.truncate(23); // YYYY-MM-DDTHH:MM:SS.mmm, microseconds cut to ms

        let level = match *event.metadata().level() {
            Level::ERROR => "error",
            Level::WARN => "warn",
            Level::INFO => "info",
            Level::DEBUG | Level::TRACE => "debug",
        };
        let msg = fields.remove("message").unwrap_or_else(|| Value::from(""));

        let mut line = Map::new();
        line.insert("ts".into(), format!("{ts}Z").into());
        line.insert("level".into(), level.into());
        line.insert("service".into(), "hermes".into());
        line.insert("msg".into(), msg);
        for (k, v) in fields {
            line.entry(k).or_insert(v);
        }

        let json = serde_json::to_string(&line).map_err(|_| std::fmt::Error)?;
        writeln!(writer, "{json}")
    }
}

struct Collect<'a>(&'a mut Map<String, Value>);

impl Visit for Collect<'_> {
    fn record_str(&mut self, f: &Field, v: &str) {
        self.0.insert(f.name().into(), v.into());
    }
    fn record_i64(&mut self, f: &Field, v: i64) {
        self.0.insert(f.name().into(), v.into());
    }
    fn record_u64(&mut self, f: &Field, v: u64) {
        self.0.insert(f.name().into(), v.into());
    }
    fn record_bool(&mut self, f: &Field, v: bool) {
        self.0.insert(f.name().into(), v.into());
    }
    fn record_debug(&mut self, f: &Field, v: &dyn std::fmt::Debug) {
        self.0.insert(f.name().into(), format!("{v:?}").into());
    }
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
