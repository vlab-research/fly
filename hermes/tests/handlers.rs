use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use hermes::{
    config::Config,
    handlers::{build_router, AppState},
    producer::EventProducer,
    signature::{sign_sha256, webhook_token},
};
use http_body_util::BodyExt;
use serde_json::json;
use std::sync::{Arc, Mutex};
use tower::ServiceExt;

// --- Mock producer ---

struct MockProducer {
    calls: Mutex<Vec<(String, String, Vec<u8>)>>,
    ready: bool,
}

impl MockProducer {
    fn new() -> Self {
        MockProducer {
            calls: Mutex::new(vec![]),
            ready: true,
        }
    }

    fn get_calls(&self) -> Vec<(String, String, Vec<u8>)> {
        self.calls.lock().unwrap().clone()
    }
}

impl EventProducer for MockProducer {
    fn produce(&self, topic: &str, key: String, payload: Vec<u8>) {
        self.calls
            .lock()
            .unwrap()
            .push((topic.to_string(), key, payload));
    }

    fn is_ready(&self) -> bool {
        self.ready
    }
}

fn make_config() -> Config {
    Config {
        event_topic: "test-events".into(),
        verify_token: "test-verify-token".into(),
        kafka_brokers: "localhost:9092".into(),
        kafka_connection_timeout_ms: 30_000,
        dashboard_url: None,
        auth0_dashboard_secret: None,
        port: 8080,
        fb_app_secret: None,
        whatsapp_verify_token: Some("test-wa-token".into()),
        synthetic_require_conversation: false,
        provider_webhook_token_key: None,
    }
}

fn make_app_with_config(producer: Arc<MockProducer>, config: Config) -> axum::Router {
    let state = AppState {
        producer: producer as Arc<dyn EventProducer>,
        config: Arc::new(config),
        http_client: reqwest::Client::new(),
    };
    // Production routing — exercises the same router (and signature
    // middleware wiring) that main.rs serves.
    build_router(state)
}

fn make_app(producer: Arc<MockProducer>) -> axum::Router {
    make_app_with_config(producer, make_config())
}

fn json_post(uri: &str, body: serde_json::Value) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

// --- handleMessengerEvents tests (ported from handlers.test.js) ---

#[tokio::test]
async fn single_messaging_event_produces_one_record() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "id": "page123",
            "messaging": [{
                "sender": { "id": "user123" },
                "recipient": { "id": "page123" },
                "timestamp": 1_640_995_200_000_i64,
                "message": { "text": "Hello bot!" }
            }]
        }]
    });

    let resp = app.oneshot(json_post("/webhooks", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    let (topic, key, data) = &calls[0];
    assert_eq!(topic, "test-events");
    assert_eq!(key, "user123");
    let event: serde_json::Value = serde_json::from_slice(data).unwrap();
    assert_eq!(event["source"], "messenger");
    assert_eq!(event["sender"]["id"], "user123");
    assert_eq!(event["message"]["text"], "Hello bot!");
}

#[tokio::test]
async fn multiple_messaging_events_produce_n_records() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "messaging": [
                { "sender": { "id": "user123" }, "timestamp": 1_640_995_200_000_i64, "message": { "text": "First" } },
                { "sender": { "id": "user456" }, "timestamp": 1_640_995_201_000_i64, "message": { "text": "Second" } }
            ]
        }]
    });

    let resp = app.oneshot(json_post("/webhooks", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 2);
    let e1: serde_json::Value = serde_json::from_slice(&calls[0].2).unwrap();
    let e2: serde_json::Value = serde_json::from_slice(&calls[1].2).unwrap();
    assert_eq!(e1["message"]["text"], "First");
    assert_eq!(e2["message"]["text"], "Second");
}

#[tokio::test]
async fn single_handover_event_produces_one_record() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "messaging_handovers": [{
                "sender": { "id": "user123" },
                "recipient": { "id": "page123" },
                "timestamp": 1_640_995_200_000_i64,
                "pass_thread_control": {
                    "new_owner_app_id": "our_app_id",
                    "previous_owner_app_id": "external_app_id",
                    "metadata": "{\"completion_status\":\"success\"}"
                }
            }]
        }]
    });

    let resp = app.oneshot(json_post("/webhooks", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    let (_, key, data) = &calls[0];
    assert_eq!(key, "user123");
    let event: serde_json::Value = serde_json::from_slice(data).unwrap();
    assert_eq!(event["source"], "messenger");
    assert_eq!(
        event["pass_thread_control"]["new_owner_app_id"],
        "our_app_id"
    );
}

#[tokio::test]
async fn multiple_handover_events_produce_n_records() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "messaging_handovers": [
                { "sender": { "id": "user123" }, "timestamp": 1_640_995_200_000_i64,
                  "pass_thread_control": { "new_owner_app_id": "our_app_id", "previous_owner_app_id": "app1" } },
                { "sender": { "id": "user456" }, "timestamp": 1_640_995_201_000_i64,
                  "pass_thread_control": { "new_owner_app_id": "our_app_id", "previous_owner_app_id": "app2" } }
            ]
        }]
    });

    let resp = app.oneshot(json_post("/webhooks", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 2);
    let e1: serde_json::Value = serde_json::from_slice(&calls[0].2).unwrap();
    let e2: serde_json::Value = serde_json::from_slice(&calls[1].2).unwrap();
    assert_eq!(e1["pass_thread_control"]["previous_owner_app_id"], "app1");
    assert_eq!(e2["pass_thread_control"]["previous_owner_app_id"], "app2");
}

#[tokio::test]
async fn mixed_messaging_and_handover_produce_both() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "messaging": [{ "sender": { "id": "user123" }, "timestamp": 1_640_995_200_000_i64,
                             "message": { "text": "Hello" } }],
            "messaging_handovers": [{ "sender": { "id": "user123" }, "timestamp": 1_640_995_201_000_i64,
                                       "pass_thread_control": { "new_owner_app_id": "our_app_id", "previous_owner_app_id": "ext" } }]
        }]
    });

    let resp = app.oneshot(json_post("/webhooks", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 2);
}

#[tokio::test]
async fn missing_event_arrays_returns_200_no_produce() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({ "entry": [{ "id": "page123" }] });

    let resp = app.oneshot(json_post("/webhooks", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 0);
}

#[tokio::test]
async fn empty_event_arrays_returns_200_no_produce() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({ "entry": [{ "messaging": [], "messaging_handovers": [] }] });

    let resp = app.oneshot(json_post("/webhooks", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 0);
}

#[tokio::test]
async fn standby_events_return_200_no_produce() {
    // Handover Protocol: events for threads owned by another app arrive in
    // entry.standby. They must NOT be produced (the state machine must not
    // advance on threads we don't own) — they are logged and dropped.
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "standby": [{
                "sender": { "id": "user1" },
                "recipient": { "id": "page123" },
                "timestamp": 1_640_995_200_000_i64,
                "message": { "text": "hello from a standby thread" }
            }]
        }]
    });

    let resp = app.oneshot(json_post("/webhooks", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 0);
}

#[tokio::test]
async fn event_missing_sender_logs_and_returns_200() {
    // An event with no sender/recipient/user can't be stamped → error logged, 200 returned.
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "messaging": [{ "timestamp": 1_640_995_200_000_i64, "message": { "text": "no sender" } }]
        }]
    });

    let resp = app.oneshot(json_post("/webhooks", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 0);
}

// --- verify token ---

#[tokio::test]
async fn verify_token_valid() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer);

    let req = Request::builder()
        .method("GET")
        .uri("/webhooks?hub.verify_token=test-verify-token&hub.challenge=mychallenge")
        .body(Body::empty())
        .unwrap();

    let resp = app.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&body[..], b"mychallenge");
}

#[tokio::test]
async fn verify_token_invalid() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer);

    let req = Request::builder()
        .method("GET")
        .uri("/webhooks?hub.verify_token=wrong&hub.challenge=mychallenge")
        .body(Body::empty())
        .unwrap();

    let resp = app.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
}

// --- synthetic ---

#[tokio::test]
async fn synthetic_event_produces_with_correct_key_and_source() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({ "user": "synth_user", "some_field": "val" });

    let resp = app.oneshot(json_post("/synthetic", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    let (_, key, data) = &calls[0];
    assert_eq!(key, "synth_user");
    let event: serde_json::Value = serde_json::from_slice(data).unwrap();
    assert_eq!(event["source"], "synthetic");
    assert_eq!(event["some_field"], "val");
    assert!(event["timestamp"].as_i64().unwrap() > 0);
}

#[tokio::test]
async fn synthetic_event_missing_user_returns_400() {
    // Missing user is a malformed POST (client error), not a server error.
    // All non-200 responses are treated identically by callers (reject, don't retry),
    // so this is safe for all existing posters.
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({ "some_field": "val" });

    let resp = app.oneshot(json_post("/synthetic", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    assert_eq!(producer.get_calls().len(), 0);
}

// --- WhatsApp webhook tests ---

#[tokio::test]
async fn whatsapp_single_message_produces_one_record() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "id": "WABA_ID",
            "changes": [{
                "field": "messages",
                "value": {
                    "messaging_product": "whatsapp",
                    "metadata": { "display_phone_number": "1555", "phone_number_id": "PHONE_ID_1" },
                    "contacts": [{ "profile": { "name": "Tester" }, "wa_id": "27123456789" }],
                    "messages": [{
                        "from": "27123456789",
                        "id": "wamid.abc",
                        "timestamp": "1640995200",
                        "type": "text",
                        "text": { "body": "Hello bot!" }
                    }]
                }
            }]
        }]
    });

    let resp = app.oneshot(json_post("/whatsapp", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    let (topic, key, data) = &calls[0];
    assert_eq!(topic, "test-events");
    assert_eq!(key, "27123456789");
    let event: serde_json::Value = serde_json::from_slice(data).unwrap();
    assert_eq!(event["source"], "whatsapp");
    assert_eq!(event["phone_number_id"], "PHONE_ID_1");
    assert_eq!(event["text"]["body"], "Hello bot!");
    assert_eq!(event["timestamp"], json!(1_640_995_200_000_i64));
}

#[tokio::test]
async fn whatsapp_multiple_messages_produce_n_records() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "changes": [{
                "value": {
                    "metadata": { "phone_number_id": "PHONE_ID_1" },
                    "messages": [
                        { "from": "27111", "timestamp": "1640995200", "type": "text", "text": { "body": "First" } },
                        { "from": "27222", "timestamp": "1640995201", "type": "text", "text": { "body": "Second" } }
                    ]
                }
            }]
        }]
    });

    let resp = app.oneshot(json_post("/whatsapp", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(&calls[0].1, "27111");
    assert_eq!(&calls[1].1, "27222");
}

#[tokio::test]
async fn whatsapp_status_event_produces_record() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "changes": [{
                "value": {
                    "metadata": { "phone_number_id": "PHONE_ID_1" },
                    "statuses": [{
                        "id": "wamid.abc",
                        "status": "delivered",
                        "timestamp": "1640995200",
                        "recipient_id": "27123456789"
                    }]
                }
            }]
        }]
    });

    let resp = app.oneshot(json_post("/whatsapp", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(&calls[0].1, "27123456789");
    let event: serde_json::Value = serde_json::from_slice(&calls[0].2).unwrap();
    assert_eq!(event["source"], "whatsapp");
    assert_eq!(event["status"], "delivered");
}

#[tokio::test]
async fn whatsapp_interactive_reply_produces_record() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "changes": [{
                "value": {
                    "metadata": { "phone_number_id": "PHONE_ID_1" },
                    "messages": [{
                        "from": "27123456789",
                        "timestamp": "1640995200",
                        "type": "interactive",
                        "interactive": {
                            "type": "button_reply",
                            "button_reply": { "id": "ref_0", "title": "Yes" }
                        }
                    }]
                }
            }]
        }]
    });

    let resp = app.oneshot(json_post("/whatsapp", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    let event: serde_json::Value = serde_json::from_slice(&calls[0].2).unwrap();
    assert_eq!(event["interactive"]["button_reply"]["title"], "Yes");
}

#[tokio::test]
async fn whatsapp_missing_changes_returns_200_no_produce() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let resp = app
        .oneshot(json_post(
            "/whatsapp",
            json!({ "entry": [{ "id": "WABA" }] }),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 0);
}

#[tokio::test]
async fn whatsapp_verify_token_valid() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer);

    let req = Request::builder()
        .method("GET")
        .uri("/whatsapp?hub.verify_token=test-wa-token&hub.challenge=wachallenge")
        .body(Body::empty())
        .unwrap();

    let resp = app.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&body[..], b"wachallenge");
}

#[tokio::test]
async fn whatsapp_verify_token_invalid() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer);

    let req = Request::builder()
        .method("GET")
        .uri("/whatsapp?hub.verify_token=wrong&hub.challenge=c")
        .body(Body::empty())
        .unwrap();

    let resp = app.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
}

// --- health ---

#[tokio::test]
async fn health_returns_200_when_ready() {
    let producer = Arc::new(MockProducer::new()); // ready = true
    let app = make_app(producer);

    let req = Request::builder()
        .method("GET")
        .uri("/health")
        .body(Body::empty())
        .unwrap();
    let resp = app.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
}

// --- X-Hub-Signature-256 enforcement (FB_APP_SECRET set) ---

fn make_config_with_secret() -> Config {
    Config {
        fb_app_secret: Some("app-secret".into()),
        ..make_config()
    }
}

fn wa_message_payload() -> serde_json::Value {
    json!({
        "entry": [{
            "id": "WABA_ID",
            "changes": [{
                "field": "messages",
                "value": {
                    "messaging_product": "whatsapp",
                    "metadata": { "phone_number_id": "PHONE_ID_1" },
                    "messages": [{
                        "from": "27123456789",
                        "id": "wamid.sig",
                        "timestamp": "1640995200",
                        "type": "text",
                        "text": { "body": "hi" }
                    }]
                }
            }]
        }]
    })
}

fn signed_json_post(uri: &str, body: serde_json::Value, secret: &str) -> Request<Body> {
    let bytes = body.to_string();
    let sig = sign_sha256(secret, bytes.as_bytes());
    Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .header("x-hub-signature-256", sig)
        .body(Body::from(bytes))
        .unwrap()
}

#[tokio::test]
async fn signed_whatsapp_post_with_valid_signature_produces() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app_with_config(producer.clone(), make_config_with_secret());

    let resp = app
        .oneshot(signed_json_post(
            "/whatsapp",
            wa_message_payload(),
            "app-secret",
        ))
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 1);
}

#[tokio::test]
async fn unsigned_whatsapp_post_rejected_when_secret_configured() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app_with_config(producer.clone(), make_config_with_secret());

    let resp = app
        .oneshot(json_post("/whatsapp", wa_message_payload()))
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(producer.get_calls().len(), 0);
}

#[tokio::test]
async fn wrongly_signed_whatsapp_post_rejected() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app_with_config(producer.clone(), make_config_with_secret());

    let resp = app
        .oneshot(signed_json_post(
            "/whatsapp",
            wa_message_payload(),
            "wrong-secret",
        ))
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(producer.get_calls().len(), 0);
}

#[tokio::test]
async fn signed_messenger_post_with_valid_signature_produces() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app_with_config(producer.clone(), make_config_with_secret());

    let payload = json!({
        "entry": [{
            "id": "page123",
            "messaging": [{
                "sender": { "id": "user123" },
                "recipient": { "id": "page123" },
                "timestamp": 1_640_995_200_000_i64,
                "message": { "text": "Hello bot!" }
            }]
        }]
    });

    let resp = app
        .oneshot(signed_json_post("/webhooks", payload, "app-secret"))
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 1);
}

#[tokio::test]
async fn unsigned_messenger_post_rejected_when_secret_configured() {
    let producer = Arc::new(MockProducer::new());
    let app = make_app_with_config(producer.clone(), make_config_with_secret());

    let payload = json!({ "entry": [] });
    let resp = app.oneshot(json_post("/webhooks", payload)).await.unwrap();

    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(producer.get_calls().len(), 0);
}

#[tokio::test]
async fn verify_handshake_and_synthetic_bypass_signature_check() {
    // Meta does not sign the GET handshake; /synthetic is internal injection.
    let producer = Arc::new(MockProducer::new());
    let app = make_app_with_config(producer.clone(), make_config_with_secret());

    let req = Request::builder()
        .method("GET")
        .uri("/whatsapp?hub.verify_token=test-wa-token&hub.challenge=ok")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let synthetic = json!({ "user": "u1", "event": "external" });
    let resp = app
        .oneshot(json_post("/synthetic", synthetic))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 1);
}

// --- Envelope stamping tests for account_id and platform ---

#[tokio::test]
async fn synthetic_with_full_triple_produces_stamped_event() {
    // /synthetic with user, account_id, platform all present
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "user": "u1",
        "account_id": "acct123",
        "platform": "messenger",
        "event": { "type": "message_received" }
    });

    let resp = app.oneshot(json_post("/synthetic", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    let event: serde_json::Value = serde_json::from_slice(&calls[0].2).unwrap();
    assert_eq!(event["source"], "synthetic");
    assert_eq!(event["platform"], "messenger");
    assert_eq!(event["account_id"], "acct123");
    assert_eq!(event["user"], "u1");
}

#[tokio::test]
async fn synthetic_with_page_alias_stamps_account_id_from_page() {
    // /synthetic with "page" instead of "account_id"
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "user": "u1",
        "page": "page_id_123",
        "platform": "whatsapp",
        "event": { "type": "test" }
    });

    let resp = app.oneshot(json_post("/synthetic", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    let event: serde_json::Value = serde_json::from_slice(&calls[0].2).unwrap();
    assert_eq!(event["account_id"], "page_id_123");
    assert_eq!(event["platform"], "whatsapp");
    // Original page field must survive
    assert_eq!(event["page"], "page_id_123");
}

#[tokio::test]
async fn synthetic_gate_off_missing_platform_warns_and_succeeds() {
    // Gate off (default): missing platform is accepted with warning
    let producer = Arc::new(MockProducer::new());
    let mut config = make_config();
    config.synthetic_require_conversation = false;
    let app = make_app_with_config(producer.clone(), config);

    let payload = json!({
        "user": "u1",
        "account_id": "acct123",
        "event": { "type": "test" }
    });

    let resp = app.oneshot(json_post("/synthetic", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 1);
}

#[tokio::test]
async fn synthetic_gate_on_missing_platform_returns_400() {
    // Gate on: missing platform returns 400, nothing produced
    let producer = Arc::new(MockProducer::new());
    let mut config = make_config();
    config.synthetic_require_conversation = true;
    let app = make_app_with_config(producer.clone(), config);

    let payload = json!({
        "user": "u1",
        "account_id": "acct123",
        "event": { "type": "test" }
    });

    let resp = app.oneshot(json_post("/synthetic", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    assert_eq!(producer.get_calls().len(), 0);
}

#[tokio::test]
async fn synthetic_gate_on_with_full_triple_succeeds() {
    // Gate on: all three present → 200
    let producer = Arc::new(MockProducer::new());
    let mut config = make_config();
    config.synthetic_require_conversation = true;
    let app = make_app_with_config(producer.clone(), config);

    let payload = json!({
        "user": "u1",
        "account_id": "acct123",
        "platform": "messenger",
        "event": { "type": "test" }
    });

    let resp = app.oneshot(json_post("/synthetic", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 1);
}

#[tokio::test]
async fn messenger_echo_produces_account_id_from_sender() {
    // Messenger echo: account_id should be sender.id
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "id": "page123",
            "messaging": [{
                "sender": { "id": "account_id_value" },
                "recipient": { "id": "participant_id" },
                "timestamp": 1_640_995_200_000_i64,
                "message": {
                    "mid": "mid.1",
                    "is_echo": true,
                    "text": "Echo message"
                }
            }]
        }]
    });

    let resp = app.oneshot(json_post("/webhooks", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    let event: serde_json::Value = serde_json::from_slice(&calls[0].2).unwrap();
    assert_eq!(event["platform"], "messenger");
    assert_eq!(event["account_id"], "account_id_value");
}

#[tokio::test]
async fn whatsapp_produces_account_id_from_phone_number_id_and_platform() {
    // WhatsApp: account_id should be phone_number_id, platform should be "whatsapp"
    let producer = Arc::new(MockProducer::new());
    let app = make_app(producer.clone());

    let payload = json!({
        "entry": [{
            "id": "WABA_ID",
            "changes": [{
                "field": "messages",
                "value": {
                    "messaging_product": "whatsapp",
                    "metadata": { "display_phone_number": "1555", "phone_number_id": "PHONE_ID_ACCT" },
                    "messages": [{
                        "from": "27123456789",
                        "id": "wamid.abc",
                        "timestamp": "1640995200",
                        "type": "text",
                        "text": { "body": "WhatsApp message" }
                    }]
                }
            }]
        }]
    });

    let resp = app.oneshot(json_post("/whatsapp", payload)).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    let event: serde_json::Value = serde_json::from_slice(&calls[0].2).unwrap();
    assert_eq!(event["platform"], "whatsapp");
    assert_eq!(event["account_id"], "PHONE_ID_ACCT");
    assert_eq!(event["phone_number_id"], "PHONE_ID_ACCT");
}

// --- Partner webhooks: token derived from PROVIDER_WEBHOOK_TOKEN_KEY ---

const TOKEN_KEY: &str = "partner-token-key";

fn make_partner_config() -> Config {
    Config {
        provider_webhook_token_key: Some(TOKEN_KEY.into()),
        ..make_config()
    }
}

/// Where a partner webhook request carries its token.
#[derive(Clone, Copy, Debug)]
enum TokenAt {
    Header,
    Path,
}

fn partner_post(
    route: &str,
    account_id: &str,
    body: &serde_json::Value,
    token: Option<(TokenAt, String)>,
    extra_headers: &[(&str, &str)],
) -> Request<Body> {
    let uri = match &token {
        Some((TokenAt::Path, t)) => format!("/{}/{}/{}", route, account_id, t),
        _ => format!("/{}/{}", route, account_id),
    };
    let mut builder = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json");
    if let Some((TokenAt::Header, t)) = &token {
        builder = builder.header("x-vlab-webhook-token", t.as_str());
    }
    for (name, value) in extra_headers {
        builder = builder.header(*name, *value);
    }
    builder.body(Body::from(body.to_string())).unwrap()
}

fn good_token(at: TokenAt, account_id: &str) -> Option<(TokenAt, String)> {
    Some((at, webhook_token(TOKEN_KEY, account_id)))
}

async fn status_and_calls(config: Config, req: Request<Body>) -> (StatusCode, usize) {
    let producer = Arc::new(MockProducer::new());
    let resp = make_app_with_config(producer.clone(), config)
        .oneshot(req)
        .await
        .unwrap();
    (resp.status(), producer.get_calls().len())
}

/// Every rejection a partner route gives for a bad token, as (token, status).
fn token_rejections(account_id: &str) -> Vec<(Option<(TokenAt, String)>, StatusCode)> {
    let other_key = webhook_token("not-our-key", account_id);
    let other_account = webhook_token(TOKEN_KEY, "SOME_OTHER_ACCOUNT");
    vec![
        (None, StatusCode::UNAUTHORIZED),
        (Some((TokenAt::Header, "".into())), StatusCode::UNAUTHORIZED),
        (
            Some((TokenAt::Header, other_key.clone())),
            StatusCode::FORBIDDEN,
        ),
        (Some((TokenAt::Path, other_key)), StatusCode::FORBIDDEN),
        (
            Some((TokenAt::Header, other_account.clone())),
            StatusCode::FORBIDDEN,
        ),
        (Some((TokenAt::Path, other_account)), StatusCode::FORBIDDEN),
        (
            Some((TokenAt::Header, "not-hex".into())),
            StatusCode::FORBIDDEN,
        ),
    ]
}

// --- Turn.io webhooks (POST /turn/{account_id}) ---

const TURN_ACCOUNT: &str = "TURN_ACCOUNT_1";

fn turn_items() -> (serde_json::Value, serde_json::Value) {
    let messages = json!([
        {
            "from": "27123456789",
            "id": "wamid.t1",
            "timestamp": "1640995200",
            "type": "text",
            "text": { "body": "hi" },
            "referral": { "source_type": "ad", "source_id": "120200000000001", "ref": "form.short1" }
        },
        {
            "from": "27123456789",
            "id": "wamid.t2",
            "timestamp": "1640995201",
            "type": "interactive",
            "interactive": { "type": "button_reply", "button_reply": { "id": "yes", "title": "Yes" } }
        }
    ]);
    let statuses = json!([{
        "id": "wamid.out",
        "status": "failed",
        "timestamp": "1640995202",
        "recipient_id": "27123456789",
        "errors": [{ "code": 131026, "title": "Message undeliverable" }]
    }]);
    (messages, statuses)
}

fn turn_post(body: &serde_json::Value, at: TokenAt, subscription: Option<&str>) -> Request<Body> {
    let headers: Vec<(&str, &str)> = subscription
        .map(|s| vec![("x-turn-hook-subscription", s)])
        .unwrap_or_default();
    partner_post(
        "turn",
        TURN_ACCOUNT,
        body,
        good_token(at, TURN_ACCOUNT),
        &headers,
    )
}

/// A Cloud API body carrying the same items, for byte-identity checks.
fn cloud_body(
    account_id: &str,
    messages: &serde_json::Value,
    statuses: &serde_json::Value,
) -> serde_json::Value {
    json!({
        "object": "whatsapp_business_account",
        "entry": [{
            "id": "WABA_ID",
            "changes": [{
                "field": "messages",
                "value": {
                    "messaging_product": "whatsapp",
                    "metadata": { "display_phone_number": "1555", "phone_number_id": account_id },
                    "contacts": [{ "profile": { "name": "Tester" }, "wa_id": "27123456789" }],
                    "messages": messages,
                    "statuses": statuses
                }
            }]
        }]
    })
}

async fn whatsapp_calls(body: serde_json::Value) -> Vec<(String, String, Vec<u8>)> {
    let producer = Arc::new(MockProducer::new());
    let resp = make_app_with_config(producer.clone(), make_partner_config())
        .oneshot(json_post("/whatsapp", body))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    producer.get_calls()
}

#[tokio::test]
async fn turn_with_token_in_header_or_path_produces_same_events_as_whatsapp() {
    let (messages, statuses) = turn_items();
    let turn_body = json!({
        "contacts": [{ "profile": { "name": "Tester" }, "wa_id": "27123456789" }],
        "messages": messages,
        "statuses": statuses
    });
    let cloud_calls = whatsapp_calls(cloud_body(TURN_ACCOUNT, &messages, &statuses)).await;

    for at in [TokenAt::Header, TokenAt::Path] {
        let producer = Arc::new(MockProducer::new());
        let resp = make_app_with_config(producer.clone(), make_partner_config())
            .oneshot(turn_post(&turn_body, at, Some("whatsapp")))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "token in {:?}", at);

        let turn_calls = producer.get_calls();
        assert_eq!(turn_calls.len(), 3);
        assert_eq!(turn_calls, cloud_calls, "token in {:?}", at);

        let first: serde_json::Value = serde_json::from_slice(&turn_calls[0].2).unwrap();
        assert_eq!(first["account_id"], TURN_ACCOUNT);
        assert_eq!(first["phone_number_id"], TURN_ACCOUNT);
        assert_eq!(first["platform"], "whatsapp");
        assert_eq!(first["source"], "whatsapp");
    }
}

#[tokio::test]
async fn turn_absent_subscription_header_is_processed() {
    let (messages, _) = turn_items();
    let (status, calls) = status_and_calls(
        make_partner_config(),
        turn_post(&json!({ "messages": messages }), TokenAt::Header, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(calls, 2);
}

#[tokio::test]
async fn turn_status_with_nested_recipient_is_keyed_on_it() {
    let body = json!({
        "statuses": [{
            "id": "wamid.out", "status": "delivered", "timestamp": "1640995200",
            "message": { "recipient_id": "27123456789" }
        }]
    });
    let producer = Arc::new(MockProducer::new());
    let resp = make_app_with_config(producer.clone(), make_partner_config())
        .oneshot(turn_post(&body, TokenAt::Header, Some("whatsapp")))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].1, "27123456789");
    let event: serde_json::Value = serde_json::from_slice(&calls[0].2).unwrap();
    assert_eq!(event["recipient_id"], "27123456789");
}

#[tokio::test]
async fn turn_bad_or_missing_token_is_rejected_and_produces_nothing() {
    // FB_APP_SECRET unset puts /whatsapp in unsigned dev mode; /turn has none.
    let (messages, _) = turn_items();
    let body = json!({ "messages": messages });
    for (token, expected) in token_rejections(TURN_ACCOUNT) {
        let req = partner_post(
            "turn",
            TURN_ACCOUNT,
            &body,
            token.clone(),
            &[("x-turn-hook-subscription", "whatsapp")],
        );
        let (status, calls) = status_and_calls(make_partner_config(), req).await;
        assert_eq!(status, expected, "token {:?}", token);
        assert_eq!(calls, 0);
    }
}

#[tokio::test]
async fn turn_signature_header_alone_is_not_enough() {
    let (messages, _) = turn_items();
    let req = partner_post(
        "turn",
        TURN_ACCOUNT,
        &json!({ "messages": messages }),
        None,
        &[(
            "x-turn-hook-signature",
            "PzqzmGtlarsXrz6xRD7WwI74//n+qDkVkJ0bQhrsib4=",
        )],
    );
    assert_eq!(
        status_and_calls(make_partner_config(), req).await,
        (StatusCode::UNAUTHORIZED, 0)
    );
}

#[tokio::test]
async fn partner_routes_without_a_key_are_503() {
    // Signed with the key hermes would use, but hermes has none configured.
    let (messages, _) = turn_items();
    for route in ["turn", "360dialog"] {
        for at in [TokenAt::Header, TokenAt::Path] {
            let req = partner_post(
                route,
                TURN_ACCOUNT,
                &json!({ "messages": messages }),
                good_token(at, TURN_ACCOUNT),
                &[],
            );
            assert_eq!(
                status_and_calls(make_config(), req).await,
                (StatusCode::SERVICE_UNAVAILABLE, 0),
                "/{} token in {:?}",
                route,
                at
            );
        }
    }
}

#[tokio::test]
async fn path_token_wins_over_header_token() {
    let (messages, _) = turn_items();
    let body = json!({ "messages": messages });
    let good = webhook_token(TOKEN_KEY, TURN_ACCOUNT);
    let bad = webhook_token("not-our-key", TURN_ACCOUNT);

    let req = partner_post(
        "turn",
        TURN_ACCOUNT,
        &body,
        Some((TokenAt::Path, good.clone())),
        &[("x-vlab-webhook-token", &bad)],
    );
    assert_eq!(
        status_and_calls(make_partner_config(), req).await,
        (StatusCode::OK, 2)
    );

    let req = partner_post(
        "turn",
        TURN_ACCOUNT,
        &body,
        Some((TokenAt::Path, bad)),
        &[("x-vlab-webhook-token", &good)],
    );
    assert_eq!(
        status_and_calls(make_partner_config(), req).await,
        (StatusCode::FORBIDDEN, 0)
    );
}

#[tokio::test]
async fn turn_non_whatsapp_subscription_is_200_and_dropped() {
    let (messages, _) = turn_items();
    let body = json!({ "messages": messages });
    for subscription in ["turn", "journey_outbound", "channel"] {
        let (status, calls) = status_and_calls(
            make_partner_config(),
            turn_post(&body, TokenAt::Header, Some(subscription)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "subscription {}", subscription);
        assert_eq!(calls, 0);
    }
}

// --- 360dialog webhooks (POST /360dialog/{account_id}) ---

const D360_ACCOUNT: &str = "109870685575255";

fn d360_post(body: &serde_json::Value, at: TokenAt) -> Request<Body> {
    partner_post(
        "360dialog",
        D360_ACCOUNT,
        body,
        good_token(at, D360_ACCOUNT),
        &[],
    )
}

#[tokio::test]
async fn d360_with_token_in_header_or_path_produces_same_events_as_whatsapp() {
    let (messages, statuses) = turn_items();
    let body = cloud_body(D360_ACCOUNT, &messages, &statuses);
    let cloud_calls = whatsapp_calls(body.clone()).await;
    assert_eq!(cloud_calls.len(), 3);

    for at in [TokenAt::Header, TokenAt::Path] {
        let producer = Arc::new(MockProducer::new());
        let resp = make_app_with_config(producer.clone(), make_partner_config())
            .oneshot(d360_post(&body, at))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "token in {:?}", at);
        assert_eq!(producer.get_calls(), cloud_calls, "token in {:?}", at);
    }
}

#[tokio::test]
async fn d360_bad_or_missing_token_is_rejected_and_produces_nothing() {
    let (messages, statuses) = turn_items();
    let body = cloud_body(D360_ACCOUNT, &messages, &statuses);
    for (token, expected) in token_rejections(D360_ACCOUNT) {
        let req = partner_post("360dialog", D360_ACCOUNT, &body, token.clone(), &[]);
        let (status, calls) = status_and_calls(make_partner_config(), req).await;
        assert_eq!(status, expected, "token {:?}", token);
        assert_eq!(calls, 0);
    }
}

#[tokio::test]
async fn d360_change_for_another_phone_number_id_is_200_and_dropped() {
    let (messages, statuses) = turn_items();
    let other = cloud_body("SOME_OTHER_NUMBER", &messages, &statuses);
    assert_eq!(
        status_and_calls(make_partner_config(), d360_post(&other, TokenAt::Header)).await,
        (StatusCode::OK, 0)
    );

    // Only the matching change of a mixed body is produced.
    let mut mixed = cloud_body(D360_ACCOUNT, &messages, &json!([]));
    let foreign = other["entry"][0]["changes"][0].clone();
    mixed["entry"][0]["changes"]
        .as_array_mut()
        .unwrap()
        .push(foreign);
    assert_eq!(
        status_and_calls(make_partner_config(), d360_post(&mixed, TokenAt::Header)).await,
        (StatusCode::OK, 2)
    );
}

#[tokio::test]
async fn d360_body_not_json_is_400() {
    let req = Request::builder()
        .method("POST")
        .uri(format!("/360dialog/{}", D360_ACCOUNT))
        .header(
            "x-vlab-webhook-token",
            webhook_token(TOKEN_KEY, D360_ACCOUNT),
        )
        .body(Body::from("not json"))
        .unwrap();
    assert_eq!(
        status_and_calls(make_partner_config(), req).await,
        (StatusCode::BAD_REQUEST, 0)
    );
}

#[tokio::test]
async fn d360_ignores_meta_app_signature() {
    // 360dialog does not sign with our Meta app secret; FB_APP_SECRET must not apply.
    let (messages, statuses) = turn_items();
    let config = Config {
        fb_app_secret: Some("app-secret".into()),
        ..make_partner_config()
    };
    let req = d360_post(
        &cloud_body(D360_ACCOUNT, &messages, &statuses),
        TokenAt::Header,
    );
    assert_eq!(status_and_calls(config, req).await, (StatusCode::OK, 3));
}

// --- /video-events ---

fn moviehouse_body(value_type: &str) -> serde_json::Value {
    json!({
        "user": "u1",
        "account_id": "acct1",
        "page": "acct1",
        "platform": "messenger",
        "data": { "currentTime": 31.2 },
        "event": { "type": "external", "value": { "type": value_type, "id": "76979871" } }
    })
}

#[tokio::test]
async fn video_event_produces_the_same_record_as_synthetic() {
    let video = Arc::new(MockProducer::new());
    let resp = make_app(video.clone())
        .oneshot(json_post(
            "/video-events",
            moviehouse_body("moviehouse:heartbeat"),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let synthetic = Arc::new(MockProducer::new());
    let resp = make_app(synthetic.clone())
        .oneshot(json_post(
            "/synthetic",
            moviehouse_body("moviehouse:heartbeat"),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let (video_calls, synthetic_calls) = (video.get_calls(), synthetic.get_calls());
    assert_eq!(video_calls.len(), 1);
    assert_eq!(synthetic_calls.len(), 1);
    let (topic, key, data) = &video_calls[0];
    assert_eq!(topic, "test-events");
    assert_eq!(key, "u1");

    let mut produced: serde_json::Value = serde_json::from_slice(data).unwrap();
    let mut reference: serde_json::Value = serde_json::from_slice(&synthetic_calls[0].2).unwrap();
    assert!(produced["timestamp"].as_i64().unwrap() > 0);
    produced["timestamp"] = json!(0);
    reference["timestamp"] = json!(0);
    assert_eq!(
        serde_json::to_string(&produced).unwrap(),
        serde_json::to_string(&reference).unwrap()
    );
    assert_eq!(
        produced,
        json!({
            "user": "u1",
            "account_id": "acct1",
            "page": "acct1",
            "platform": "messenger",
            "data": { "currentTime": 31.2 },
            "event": { "type": "external", "value": { "type": "moviehouse:heartbeat", "id": "76979871" } },
            "source": "synthetic",
            "timestamp": 0
        })
    );
}

#[tokio::test]
async fn video_event_with_a_forbidden_type_is_400_and_produces_nothing() {
    let mut not_external = moviehouse_body("moviehouse:play");
    not_external["event"] =
        json!({ "type": "restore_state", "value": { "type": "moviehouse:play", "id": "v" } });

    for body in [moviehouse_body("payment:reloadly"), not_external] {
        let producer = Arc::new(MockProducer::new());
        let resp = make_app(producer.clone())
            .oneshot(json_post("/video-events", body))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert_eq!(producer.get_calls().len(), 0);
    }
}

#[tokio::test]
async fn video_event_over_4kib_is_rejected_and_produces_nothing() {
    let mut body = moviehouse_body("moviehouse:play");
    body["padding"] = json!("x".repeat(5000));

    let producer = Arc::new(MockProducer::new());
    let resp = make_app(producer.clone())
        .oneshot(json_post("/video-events", body))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(producer.get_calls().len(), 0);
}

#[tokio::test]
async fn video_event_gate_on_missing_platform_is_400() {
    let producer = Arc::new(MockProducer::new());
    let mut config = make_config();
    config.synthetic_require_conversation = true;
    let mut body = moviehouse_body("moviehouse:play");
    body.as_object_mut().unwrap().remove("platform");

    let resp = make_app_with_config(producer.clone(), config)
        .oneshot(json_post("/video-events", body))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    assert_eq!(producer.get_calls().len(), 0);
}

#[tokio::test]
async fn synthetic_still_accepts_any_event_type_and_forwards_unknown_fields() {
    let producer = Arc::new(MockProducer::new());
    let body = json!({
        "user": "u1",
        "account_id": "acct1",
        "platform": "messenger",
        "md": { "k": "v" },
        "event": { "type": "repeat_payment", "value": { "anything": [1, 2] } }
    });

    let resp = make_app(producer.clone())
        .oneshot(json_post("/synthetic", body))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let calls = producer.get_calls();
    assert_eq!(calls.len(), 1);
    let event: serde_json::Value = serde_json::from_slice(&calls[0].2).unwrap();
    assert_eq!(event["event"]["type"], "repeat_payment");
    assert_eq!(event["md"], json!({ "k": "v" }));
}

#[tokio::test]
async fn synthetic_accepts_a_body_over_4kib() {
    let producer = Arc::new(MockProducer::new());
    let body = json!({ "user": "u1", "padding": "x".repeat(5000) });

    let resp = make_app(producer.clone())
        .oneshot(json_post("/synthetic", body))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(producer.get_calls().len(), 1);
}

#[tokio::test]
async fn video_event_cors_preflight_is_allowed() {
    let app =
        make_app(Arc::new(MockProducer::new())).layer(tower_http::cors::CorsLayer::permissive());
    let req = Request::builder()
        .method("OPTIONS")
        .uri("/video-events")
        .header("origin", "https://example.netlify.app")
        .header("access-control-request-method", "POST")
        .header("access-control-request-headers", "content-type")
        .body(Body::empty())
        .unwrap();
    let resp = app.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(resp.headers().contains_key("access-control-allow-origin"));
}
