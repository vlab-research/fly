use std::collections::HashMap;

pub struct Config {
    pub event_topic: String,
    pub verify_token: String,
    pub kafka_brokers: String,
    pub kafka_connection_timeout_ms: u64,
    pub dashboard_url: Option<String>,
    pub auth0_dashboard_secret: Option<String>,
    pub port: u16,
    /// If set, enables X-Hub-Signature-256 verification on POST /webhooks.
    pub fb_app_secret: Option<String>,
    /// Verify token for the WhatsApp Cloud API webhook (GET /whatsapp handshake).
    pub whatsapp_verify_token: Option<String>,
    /// When true, /synthetic rejects requests missing user, account_id, or platform with 400.
    /// When false (default), missing account_id/platform are accepted with warning log.
    pub synthetic_require_conversation: bool,
    /// Turn webhook HMAC secrets keyed by account_id (TURN_WEBHOOK_SECRETS).
    /// Empty means every POST /turn/{account_id} is 404.
    pub turn_webhook_secrets: HashMap<String, String>,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let synthetic_require_conversation = std::env::var("SYNTHETIC_REQUIRE_CONVERSATION")
            .ok()
            .map(|s| {
                let lower = s.to_lowercase();
                lower == "true" || lower == "1"
            })
            .unwrap_or(false);

        Ok(Config {
            event_topic: std::env::var("BOTSERVER_EVENT_TOPIC")
                .map_err(|_| "BOTSERVER_EVENT_TOPIC not set")?,
            verify_token: std::env::var("VERIFY_TOKEN")
                .map_err(|_| "VERIFY_TOKEN not set")?,
            kafka_brokers: std::env::var("KAFKA_BROKERS")
                .map_err(|_| "KAFKA_BROKERS not set")?,
            kafka_connection_timeout_ms: std::env::var("KAFKA_CONNECTION_TIMEOUT")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(30_000),
            dashboard_url: std::env::var("DASHBOARD_URL").ok(),
            auth0_dashboard_secret: std::env::var("AUTH0_DASHBOARD_SECRET").ok(),
            port: std::env::var("PORT")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(8080),
            fb_app_secret: std::env::var("FB_APP_SECRET").ok(),
            whatsapp_verify_token: std::env::var("WHATSAPP_VERIFY_TOKEN").ok(),
            synthetic_require_conversation,
            turn_webhook_secrets: parse_turn_webhook_secrets(
                std::env::var("TURN_WEBHOOK_SECRETS").ok().as_deref(),
            )?,
        })
    }
}

/// Parses TURN_WEBHOOK_SECRETS, a JSON object `{"<account_id>": "<hmac_secret>"}`.
/// Unset or blank is an empty map. Anything else that is not an object of
/// non-empty strings is an error, so a typo stops startup instead of 404ing
/// every Turn webhook (which makes Turn stop retrying).
pub fn parse_turn_webhook_secrets(raw: Option<&str>) -> Result<HashMap<String, String>, String> {
    let raw = match raw.map(str::trim) {
        None | Some("") => return Ok(HashMap::new()),
        Some(r) => r,
    };
    let secrets: HashMap<String, String> = serde_json::from_str(raw).map_err(|e| {
        format!("TURN_WEBHOOK_SECRETS must be a JSON object of account_id -> secret strings: {}", e)
    })?;
    if let Some((account, _)) = secrets.iter().find(|(k, v)| k.is_empty() || v.is_empty()) {
        return Err(format!(
            "TURN_WEBHOOK_SECRETS has an empty account_id or secret (account_id {:?})",
            account
        ));
    }
    Ok(secrets)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unset_or_blank_is_empty() {
        assert!(parse_turn_webhook_secrets(None).unwrap().is_empty());
        assert!(parse_turn_webhook_secrets(Some("  ")).unwrap().is_empty());
        assert!(parse_turn_webhook_secrets(Some("{}")).unwrap().is_empty());
    }

    #[test]
    fn parses_object_of_strings() {
        let m = parse_turn_webhook_secrets(Some(r#"{"111": "s1", "222": "s2"}"#)).unwrap();
        assert_eq!(m.len(), 2);
        assert_eq!(m["111"], "s1");
        assert_eq!(m["222"], "s2");
    }

    #[test]
    fn malformed_is_an_error() {
        assert!(parse_turn_webhook_secrets(Some("not json")).is_err());
        assert!(parse_turn_webhook_secrets(Some(r#"["s1"]"#)).is_err());
        assert!(parse_turn_webhook_secrets(Some(r#"{"111": 5}"#)).is_err());
        assert!(parse_turn_webhook_secrets(Some(r#"{"111": ""}"#)).is_err());
        assert!(parse_turn_webhook_secrets(Some(r#"{"": "s"}"#)).is_err());
    }
}
