use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use hermes::{
    config::Config,
    handlers::{build_router, AppState},
    logging,
    producer::EventProducer,
};
use serde_json::{json, Value};
use std::io::Write;
use std::sync::{Arc, Mutex};
use tower::ServiceExt;
use tracing_subscriber::EnvFilter;

const PHONE: &str = "2348012345678";
const NAME: &str = "Chidinma Okafor";
const TEXT: &str = "my secret answer about malaria";

#[derive(Clone, Default)]
struct Buf(Arc<Mutex<Vec<u8>>>);

impl Write for Buf {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Buf {
    type Writer = Buf;
    fn make_writer(&'a self) -> Buf {
        self.clone()
    }
}

struct NoopProducer;

impl EventProducer for NoopProducer {
    fn produce(&self, _: &str, _: String, _: Vec<u8>) {}
    fn is_ready(&self) -> bool {
        true
    }
}

fn app() -> axum::Router {
    build_router(AppState {
        producer: Arc::new(NoopProducer),
        config: Arc::new(Config {
            event_topic: "t".into(),
            verify_token: "v".into(),
            kafka_brokers: "localhost:9092".into(),
            kafka_connection_timeout_ms: 1,
            dashboard_url: None,
            auth0_dashboard_secret: None,
            port: 0,
            fb_app_secret: None,
            whatsapp_verify_token: None,
            synthetic_require_conversation: false,
            provider_webhook_token_key: None,
        }),
        http_client: reqwest::Client::new(),
    })
}

fn post(uri: &str, body: &Value) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

fn wa_change(value: Value) -> Value {
    json!({ "object": "whatsapp_business_account",
            "entry": [{ "id": "waba1", "changes": [{ "field": "messages", "value": value }] }] })
}

fn contacts() -> Value {
    json!([{ "wa_id": PHONE, "profile": { "name": NAME } }])
}

#[tokio::test]
async fn dropped_and_standby_payloads_log_no_body_at_any_level() {
    let buf = Buf::default();
    let _guard =
        tracing::subscriber::set_default(logging::subscriber(buf.clone(), EnvFilter::new("trace")));

    let payloads = [
        // messenger: standby, unprocessable change, entry with nothing, no recipient
        (
            "/webhooks",
            json!({ "object": "page", "entry": [{ "id": "page1", "standby": [{
            "sender": { "id": PHONE }, "message": { "text": TEXT } }] }] }),
        ),
        (
            "/webhooks",
            json!({ "object": "page", "entry": [{ "id": "page1", "changes": [{
            "field": "feed", "value": { "from": { "name": NAME, "id": PHONE }, "message": TEXT } }] }] }),
        ),
        (
            "/webhooks",
            json!({ "object": "page", "entry": [{ "id": "page1", "unknown": [{ "text": TEXT, "name": NAME }] }] }),
        ),
        (
            "/webhooks",
            json!({ "object": "page", "entry": [{ "id": "page1", "messaging": [{
            "message": { "text": TEXT, "phone": PHONE } }] }] }),
        ),
        ("/webhooks", json!({ "object": NAME, "text": TEXT })),
        // whatsapp: no entry, no changes, no value, no messages/statuses, empty phone_number_id
        (
            "/whatsapp",
            json!({ "object": "x", "contacts": contacts(), "text": TEXT }),
        ),
        (
            "/whatsapp",
            json!({ "entry": [{ "id": "waba1", "contacts": contacts() }] }),
        ),
        (
            "/whatsapp",
            json!({ "entry": [{ "changes": [{ "field": "messages", "contacts": contacts() }] }] }),
        ),
        (
            "/whatsapp",
            wa_change(json!({ "metadata": { "phone_number_id": "pn1" }, "contacts": contacts() })),
        ),
        (
            "/whatsapp",
            wa_change(json!({ "contacts": contacts(), "messages": [{
            "from": PHONE, "text": { "body": TEXT }, "type": "text" }] })),
        ),
    ];

    for (uri, body) in &payloads {
        let res = app().oneshot(post(uri, body)).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK, "{uri} {body}");
    }

    let out = String::from_utf8(buf.0.lock().unwrap().clone()).unwrap();
    assert!(!out.is_empty());
    for secret in [PHONE, NAME, TEXT, "Okafor", "malaria"] {
        assert!(!out.contains(secret), "{secret:?} leaked into logs:\n{out}");
    }
    assert!(!out.contains("\x1b["), "ANSI escapes in logs:\n{out}");

    for line in out.lines() {
        let v: Value = serde_json::from_str(line).expect("each line is one JSON object");
        let ts = v["ts"].as_str().expect("ts");
        assert_eq!(ts.len(), 24, "RFC 3339 UTC with ms: {ts}");
        assert!(ts.ends_with('Z'));
        assert!(["debug", "info", "warn", "error"].contains(&v["level"].as_str().unwrap()));
        assert_eq!(v["service"], "hermes");
        assert!(v["msg"].as_str().is_some_and(|m| !m.is_empty()));
        for old in ["message", "timestamp", "target", "fields"] {
            assert!(v.get(old).is_none(), "{old} key in {line}");
        }
    }
    for tag in [
        "STANDBY",
        "DROP",
        "NO_CONVERSATION_WHATSAPP",
        "NO_CONVERSATION_MESSENGER",
    ] {
        assert!(
            out.contains(&format!("\"tag\":\"{tag}\"")),
            "no {tag} line:\n{out}"
        );
    }
}
