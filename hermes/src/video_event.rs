//! `POST /video-events`: the moviehouse player's events, validated against a
//! fixed shape and rebuilt into the record `/synthetic` would produce for the
//! same body. The client's JSON is never forwarded; only validated fields are
//! copied into a fresh message.

use serde::Deserialize;
use serde_json::{Map, Value};
use std::fmt;

/// Route-level request body limit. A moviehouse body is a few hundred bytes.
pub const MAX_VIDEO_EVENT_BYTES: usize = 4 * 1024;

const MAX_ID_CHARS: usize = 64;
const MAX_DATA_ENTRIES: usize = 16;
const MAX_DATA_KEY_CHARS: usize = 32;
const MAX_DATA_STRING_CHARS: usize = 256;

pub const ALLOWED_VALUE_TYPES: [&str; 8] = [
    "moviehouse:play",
    "moviehouse:pause",
    "moviehouse:ended",
    "moviehouse:seeked",
    "moviehouse:volumechange",
    "moviehouse:playbackratechange",
    "moviehouse:error",
    "moviehouse:heartbeat",
];

const ALLOWED_PLATFORMS: [&str; 2] = ["messenger", "whatsapp"];

#[derive(Deserialize)]
struct VideoEventBody {
    user: String,
    account_id: Option<String>,
    page: Option<String>,
    platform: Option<String>,
    #[serde(default)]
    data: Value,
    event: EventBody,
}

#[derive(Deserialize)]
struct EventBody {
    #[serde(rename = "type")]
    kind: String,
    value: EventValue,
}

#[derive(Deserialize)]
struct EventValue {
    #[serde(rename = "type")]
    kind: String,
    id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RejectReason {
    /// The body does not have the moviehouse shape (missing or mistyped field).
    Malformed(String),
    EventTypeNotExternal,
    ValueTypeNotAllowed,
    InvalidField(&'static str),
    InvalidPlatform,
    /// `account_id` or `platform` is absent while the conversation gate is on.
    IncompleteConversation,
}

impl fmt::Display for RejectReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RejectReason::Malformed(e) => write!(f, "malformed body: {}", e),
            RejectReason::EventTypeNotExternal => write!(f, "event.type is not \"external\""),
            RejectReason::ValueTypeNotAllowed => write!(f, "event.value.type is not allowed"),
            RejectReason::InvalidField(name) => write!(f, "invalid {}", name),
            RejectReason::InvalidPlatform => write!(f, "invalid platform"),
            RejectReason::IncompleteConversation => {
                write!(
                    f,
                    "missing account_id/platform with the conversation gate on"
                )
            }
        }
    }
}

/// A validated video event, ready to produce.
#[derive(Debug, Clone, PartialEq)]
pub struct VideoEvent {
    /// Kafka key: the participant.
    pub key: String,
    pub message: Value,
}

impl VideoEvent {
    /// True when the record lacks `account_id` or `platform`.
    pub fn is_incomplete_conversation(&self) -> bool {
        self.message.get("account_id").is_none() || self.message.get("platform").is_none()
    }
}

/// Validates a moviehouse body and builds the record to produce.
///
/// `require_conversation` is `SYNTHETIC_REQUIRE_CONVERSATION`, applied exactly
/// as `/synthetic` applies it, so the two routes accept the same moviehouse
/// bodies.
pub fn build_video_event(
    body: Value,
    now_ms: i64,
    require_conversation: bool,
) -> Result<VideoEvent, RejectReason> {
    let body: VideoEventBody =
        serde_json::from_value(body).map_err(|e| RejectReason::Malformed(e.to_string()))?;

    if body.event.kind != "external" {
        return Err(RejectReason::EventTypeNotExternal);
    }
    if !ALLOWED_VALUE_TYPES.contains(&body.event.value.kind.as_str()) {
        return Err(RejectReason::ValueTypeNotAllowed);
    }

    let video_id = checked_id("event.value.id", body.event.value.id)?;
    let user = checked_id("user", body.user)?;
    let account_id = match (body.account_id, body.page) {
        (Some(a), _) => Some(checked_id("account_id", a)?),
        (None, Some(p)) => Some(checked_id("page", p)?),
        (None, None) => None,
    };
    let platform = match body.platform {
        Some(p) if ALLOWED_PLATFORMS.contains(&p.as_str()) => Some(p),
        Some(_) => return Err(RejectReason::InvalidPlatform),
        None => None,
    };

    if require_conversation && (account_id.is_none() || platform.is_none()) {
        return Err(RejectReason::IncompleteConversation);
    }

    // Key order matches what /synthetic emits for a moviehouse body: the
    // client's own field order, then source and timestamp appended.
    let mut message = Map::new();
    message.insert("user".into(), Value::String(user.clone()));
    if let Some(account_id) = account_id {
        message.insert("account_id".into(), Value::String(account_id.clone()));
        message.insert("page".into(), Value::String(account_id));
    }
    if let Some(platform) = platform {
        message.insert("platform".into(), Value::String(platform));
    }
    message.insert("data".into(), sanitize_data(body.data));
    message.insert(
        "event".into(),
        serde_json::json!({
            "type": "external",
            "value": { "type": body.event.value.kind, "id": video_id },
        }),
    );
    message.insert("source".into(), Value::String("synthetic".into()));
    message.insert("timestamp".into(), Value::Number(now_ms.into()));

    Ok(VideoEvent {
        key: user,
        message: Value::Object(message),
    })
}

fn checked_id(field: &'static str, value: String) -> Result<String, RejectReason> {
    let ok = !value.is_empty()
        && value.chars().count() <= MAX_ID_CHARS
        && !value.chars().any(char::is_control);
    if ok {
        Ok(value)
    } else {
        Err(RejectReason::InvalidField(field))
    }
}

/// Keeps only the flat scalar entries of a Vimeo player payload. Sanitized
/// rather than rejected: a 400 here would lose a real video event.
pub fn sanitize_data(data: Value) -> Value {
    let Value::Object(entries) = data else {
        return Value::Object(Map::new());
    };
    let kept = entries
        .into_iter()
        .filter(|(k, v)| k.chars().count() <= MAX_DATA_KEY_CHARS && is_kept_scalar(v))
        .take(MAX_DATA_ENTRIES)
        .collect();
    Value::Object(kept)
}

fn is_kept_scalar(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => true,
        Value::String(s) => s.chars().count() <= MAX_DATA_STRING_CHARS,
        Value::Array(_) | Value::Object(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 1_700_000_000_000;

    fn body(value_type: &str) -> Value {
        json!({
            "user": "u1",
            "account_id": "acct1",
            "page": "acct1",
            "platform": "whatsapp",
            "data": { "duration": 120.5, "percent": 0.25, "seconds": 30 },
            "event": { "type": "external", "value": { "type": value_type, "id": "76979871" } }
        })
    }

    fn build(b: Value) -> Result<VideoEvent, RejectReason> {
        build_video_event(b, NOW, false)
    }

    #[test]
    fn every_allowed_type_is_accepted() {
        for t in ALLOWED_VALUE_TYPES {
            let ev = build(body(t)).unwrap_or_else(|e| panic!("{} rejected: {}", t, e));
            assert_eq!(ev.message["event"]["value"]["type"], t);
        }
    }

    #[test]
    fn output_matches_synthetic_record_exactly() {
        let ev = build(body("moviehouse:play")).unwrap();
        assert_eq!(ev.key, "u1");
        let expected = json!({
            "user": "u1",
            "account_id": "acct1",
            "page": "acct1",
            "platform": "whatsapp",
            "data": { "duration": 120.5, "percent": 0.25, "seconds": 30 },
            "event": { "type": "external", "value": { "type": "moviehouse:play", "id": "76979871" } },
            "source": "synthetic",
            "timestamp": NOW
        });
        assert_eq!(
            serde_json::to_string(&ev.message).unwrap(),
            serde_json::to_string(&expected).unwrap()
        );
    }

    #[test]
    fn non_external_event_types_are_rejected() {
        for t in [
            "restore_state",
            "reset",
            "redo",
            "repeat_payment",
            "bailout",
            "machine_report",
            "timeout",
            "follow_up",
            "block_user",
        ] {
            let mut b = body("moviehouse:play");
            b["event"]["type"] = json!(t);
            assert_eq!(build(b), Err(RejectReason::EventTypeNotExternal), "{}", t);
        }
    }

    #[test]
    fn external_with_other_value_types_is_rejected() {
        for t in [
            "payment:reloadly",
            "linksniffer:click",
            "moviehouse:",
            "moviehouse:PLAY",
            "moviehouse:play ",
            "",
        ] {
            assert_eq!(
                build(body(t)),
                Err(RejectReason::ValueTypeNotAllowed),
                "{:?}",
                t
            );
        }
    }

    #[test]
    fn missing_or_mistyped_fields_are_malformed() {
        let mut no_user = body("moviehouse:play");
        no_user.as_object_mut().unwrap().remove("user");
        let mut numeric_user = body("moviehouse:play");
        numeric_user["user"] = json!(123);
        let mut no_id = body("moviehouse:play");
        no_id["event"]["value"]
            .as_object_mut()
            .unwrap()
            .remove("id");
        let mut object_value = body("moviehouse:play");
        object_value["event"]["value"] = json!("moviehouse:play");

        for b in [
            no_user,
            numeric_user,
            no_id,
            object_value,
            json!([]),
            json!("x"),
        ] {
            assert!(matches!(build(b), Err(RejectReason::Malformed(_))));
        }
    }

    #[test]
    fn oversized_empty_or_control_char_ids_are_rejected() {
        let long = "x".repeat(65);
        let cases = [
            ("/user", json!(long), "user"),
            ("/user", json!(""), "user"),
            ("/user", json!("u\n1"), "user"),
            ("/account_id", json!(long), "account_id"),
            ("/account_id", json!(""), "account_id"),
            ("/account_id", json!("a\u{0}"), "account_id"),
            ("/event/value/id", json!(long), "event.value.id"),
            ("/event/value/id", json!(""), "event.value.id"),
        ];
        for (ptr, v, field) in cases {
            let mut b = body("moviehouse:play");
            *b.pointer_mut(ptr).unwrap() = v;
            assert_eq!(build(b), Err(RejectReason::InvalidField(field)), "{}", ptr);
        }
    }

    #[test]
    fn ids_at_the_limit_are_accepted() {
        let mut b = body("moviehouse:play");
        b["user"] = json!("é".repeat(64));
        b["event"]["value"]["id"] = json!("9".repeat(64));
        assert!(build(b).is_ok());
    }

    #[test]
    fn bad_platform_is_rejected() {
        for p in [
            json!("telegram"),
            json!(""),
            json!("Messenger"),
            json!("synthetic"),
        ] {
            let mut b = body("moviehouse:play");
            b["platform"] = p;
            assert_eq!(build(b), Err(RejectReason::InvalidPlatform));
        }
        let mut b = body("moviehouse:play");
        b["platform"] = json!(1);
        assert!(matches!(build(b), Err(RejectReason::Malformed(_))));
    }

    #[test]
    fn missing_account_and_platform_are_accepted_with_the_gate_off() {
        let b = json!({
            "user": "u1",
            "data": {},
            "event": { "type": "external", "value": { "type": "moviehouse:heartbeat", "id": "v" } }
        });
        let ev = build(b).unwrap();
        assert!(ev.is_incomplete_conversation());
        assert!(ev.message.get("account_id").is_none());
        assert!(ev.message.get("page").is_none());
        assert!(ev.message.get("platform").is_none());
    }

    #[test]
    fn missing_account_or_platform_is_rejected_with_the_gate_on() {
        for field in ["account_id", "platform"] {
            let mut b = body("moviehouse:play");
            b.as_object_mut().unwrap().remove(field);
            if field == "account_id" {
                b.as_object_mut().unwrap().remove("page");
            }
            assert_eq!(
                build_video_event(b, NOW, true),
                Err(RejectReason::IncompleteConversation)
            );
        }
        assert!(build_video_event(body("moviehouse:play"), NOW, true).is_ok());
    }

    #[test]
    fn page_alone_resolves_the_account() {
        let mut b = body("moviehouse:play");
        b.as_object_mut().unwrap().remove("account_id");
        b["page"] = json!("pg1");
        let ev = build(b).unwrap();
        assert_eq!(ev.message["account_id"], "pg1");
        assert_eq!(ev.message["page"], "pg1");

        let mut bad = body("moviehouse:play");
        bad.as_object_mut().unwrap().remove("account_id");
        bad["page"] = json!("");
        assert_eq!(build(bad), Err(RejectReason::InvalidField("page")));
    }

    #[test]
    fn unknown_fields_are_dropped() {
        let mut b = body("moviehouse:play");
        b["md"] = json!({ "state": "END" });
        b["state"] = json!("RESPONDING");
        b["source"] = json!("messenger");
        b["timestamp"] = json!(1);
        b["event"]["extra"] = json!(true);
        b["event"]["value"]["extra"] = json!("x");
        let ev = build(b).unwrap();
        let m = ev.message.as_object().unwrap();
        let keys: Vec<&str> = m.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            [
                "user",
                "account_id",
                "page",
                "platform",
                "data",
                "event",
                "source",
                "timestamp"
            ]
        );
        assert_eq!(m["source"], "synthetic");
        assert_eq!(m["timestamp"], NOW);
        assert_eq!(
            m["event"],
            json!({ "type": "external", "value": { "type": "moviehouse:play", "id": "76979871" } })
        );
    }

    #[test]
    fn data_keeps_flat_scalars() {
        let data = json!({
            "name": "PrivacyError",
            "message": "x".repeat(256),
            "method": "play",
            "flag": true,
            "nothing": null,
            "currentTime": 12.5
        });
        assert_eq!(sanitize_data(data.clone()), data);
    }

    #[test]
    fn data_drops_nested_long_and_excess_entries() {
        let mut data = json!({
            "nested": { "a": 1 },
            "list": [1, 2],
            "long": "x".repeat(257),
        });
        data["k".repeat(33).as_str()] = json!(1);
        for i in 0..20 {
            data[format!("n{}", i)] = json!(i);
        }
        let out = sanitize_data(data);
        let keys: Vec<&str> = out
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let expected: Vec<String> = (0..16).map(|i| format!("n{}", i)).collect();
        assert_eq!(keys, expected);
    }

    #[test]
    fn non_object_or_missing_data_becomes_empty_object() {
        for d in [json!(null), json!([1]), json!("s"), json!(3)] {
            assert_eq!(sanitize_data(d), json!({}));
        }
        let mut b = body("moviehouse:play");
        b.as_object_mut().unwrap().remove("data");
        assert_eq!(build(b).unwrap().message["data"], json!({}));
        let mut b = body("moviehouse:play");
        b["data"] = json!([1, 2]);
        assert_eq!(build(b).unwrap().message["data"], json!({}));
    }
}
