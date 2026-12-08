use crate::logging::{label, label_str};
use axum::{
    async_trait,
    body::{Body, Bytes},
    extract::{FromRequestParts, Path, Query, Request, State},
    http::{request::Parts, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use tracing::{error, warn};

use crate::config::Config;
use crate::d360::retain_account_changes;
use crate::event::{
    messenger_account_id, stamp_event, stamp_whatsapp_event, synthetic_account_id,
    synthetic_platform, synthetic_user, validate_synthetic_request,
};
use crate::producer::EventProducer;
use crate::signature::{check_webhook_token, verify_sha256, TokenCheck};
use crate::templates::handle_template_status_update;
use crate::turn::{is_whatsapp_subscription, turn_events};
use crate::video_event::{build_video_event, MAX_VIDEO_EVENT_BYTES};
use tower_http::limit::RequestBodyLimitLayer;

/// Must match main.rs's RequestBodyLimitLayer so the middleware's body
/// buffering can never be the effective request-size limit.
const MAX_BODY_BYTES: usize = 5 * 1024 * 1024;

#[derive(Clone)]
pub struct AppState {
    pub producer: Arc<dyn EventProducer>,
    pub config: Arc<Config>,
    pub http_client: reqwest::Client,
}

/// Meta webhook signature enforcement (X-Hub-Signature-256, HMAC-SHA256 of the
/// raw body with the app secret). Applied to the POST webhook routes only —
/// Meta does not sign the GET verification handshake, and /synthetic is an
/// internal injection endpoint.
///
/// No-op when FB_APP_SECRET is unset (local dev, testrunner e2e), so unsigned
/// payloads keep working there. When set, requests with a missing or invalid
/// signature are rejected 401 before any parsing or Kafka produce.
pub async fn require_meta_signature(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let secret = match state.config.fb_app_secret.as_deref() {
        Some(s) => s.to_string(),
        None => return Ok(next.run(req).await),
    };

    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, MAX_BODY_BYTES)
        .await
        .map_err(|_| StatusCode::BAD_REQUEST)?;

    let valid = parts
        .headers
        .get("x-hub-signature-256")
        .and_then(|v| v.to_str().ok())
        .map(|sig| verify_sha256(&secret, sig, &bytes))
        .unwrap_or(false);

    if !valid {
        error!(tag = "ERR", path = %parts.uri.path(), "webhook signature verification failed");
        return Err(StatusCode::UNAUTHORIZED);
    }

    let req = Request::from_parts(parts, Body::from(bytes));
    Ok(next.run(req).await)
}

/// Builds the full hermes router. Used by main.rs and integration tests so
/// tests exercise the production routing (including signature middleware).
pub fn build_router(state: AppState) -> Router {
    let signed = middleware::from_fn_with_state(state.clone(), require_meta_signature);

    Router::new()
        .route("/webhooks", get(verify_token))
        .route("/webhooks", post(handle_webhook).layer(signed.clone()))
        .route("/whatsapp", get(verify_token_whatsapp))
        .route("/whatsapp", post(handle_whatsapp).layer(signed))
        .route("/turn/:account_id", post(handle_turn))
        .route("/turn/:account_id/:token", post(handle_turn))
        .route("/360dialog/:account_id", post(handle_d360))
        .route("/360dialog/:account_id/:token", post(handle_d360))
        .route("/synthetic", post(handle_synthetic))
        .route(
            "/video-events",
            post(handle_video_event).layer(RequestBodyLimitLayer::new(MAX_VIDEO_EVENT_BYTES)),
        )
        .route("/health", get(health))
        .with_state(state)
}

#[derive(Deserialize)]
pub struct VerifyQuery {
    #[serde(rename = "hub.verify_token")]
    pub hub_verify_token: Option<String>,
    #[serde(rename = "hub.challenge")]
    pub hub_challenge: Option<String>,
}

pub async fn verify_token(
    State(state): State<AppState>,
    Query(query): Query<VerifyQuery>,
) -> impl IntoResponse {
    if query.hub_verify_token.as_deref() == Some(state.config.verify_token.as_str()) {
        (StatusCode::OK, query.hub_challenge.unwrap_or_default())
    } else {
        (StatusCode::UNAUTHORIZED, "invalid verify token".to_string())
    }
}

/// WhatsApp Cloud API webhook verification (GET /whatsapp). Uses a dedicated
/// WHATSAPP_VERIFY_TOKEN so it can be provisioned independently of Messenger.
pub async fn verify_token_whatsapp(
    State(state): State<AppState>,
    Query(query): Query<VerifyQuery>,
) -> impl IntoResponse {
    if query.hub_verify_token.is_some()
        && query.hub_verify_token.as_deref() == state.config.whatsapp_verify_token.as_deref()
    {
        (StatusCode::OK, query.hub_challenge.unwrap_or_default())
    } else {
        (StatusCode::UNAUTHORIZED, "invalid verify token".to_string())
    }
}

/// Handles WhatsApp Cloud API webhooks (POST /whatsapp). Mirrors handle_webhook
/// for source='whatsapp': walks entry[].changes[].value.{messages,statuses}[],
/// stamps each with source + phone_number_id, and publishes one raw event per
/// item. Always returns 200 so Meta does not retry on per-item errors.
pub async fn handle_whatsapp(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    produce_whatsapp_body(&state, &body).await;
    StatusCode::OK
}

/// The Cloud API body walk shared by `/whatsapp` and `/360dialog`, so both
/// produce byte-identical records for the same items.
async fn produce_whatsapp_body(state: &AppState, body: &Value) {
    let entries = match body.get("entry").and_then(|e| e.as_array()) {
        Some(e) => e,
        None => {
            warn!(
                tag = "DROP",
                object = %label(body.get("object")),
                "[DROP] whatsapp POST with no entry array"
            );
            return;
        }
    };

    for entry in entries {
        if let Err(e) = process_whatsapp_entry(state, entry).await {
            error!(tag = "ERR", err = %e, "handleWhatsAppEvents failed");
        }
    }
}

async fn process_whatsapp_entry(state: &AppState, entry: &Value) -> Result<(), String> {
    let changes = match entry.get("changes").and_then(|c| c.as_array()) {
        Some(c) => c,
        None => {
            warn!(
                tag = "DROP",
                entry_id = %label(entry.get("id")),
                "[DROP] whatsapp entry with no changes array"
            );
            return Ok(());
        }
    };

    for change in changes {
        let value = match change.get("value") {
            Some(v) => v,
            None => {
                warn!(
                    tag = "DROP",
                    field = %label(change.get("field")),
                    "[DROP] whatsapp change with no value"
                );
                continue;
            }
        };

        let phone_number_id = value
            .get("metadata")
            .and_then(|m| m.get("phone_number_id"))
            .and_then(|p| p.as_str())
            .unwrap_or("")
            .to_string();

        if value.get("messages").is_none() && value.get("statuses").is_none() {
            warn!(
                tag = "DROP",
                field = %label(change.get("field")),
                account_id = %phone_number_id,
                "[DROP] whatsapp change with no messages/statuses"
            );
        }

        // Log when phone_number_id is empty (no account_id derivable)
        if phone_number_id.is_empty() {
            warn!(
                tag = "NO_CONVERSATION_WHATSAPP",
                field = %label(change.get("field")),
                "[NO_CONVERSATION_WHATSAPP] empty phone_number_id in change"
            );
        }

        for key in &["messages", "statuses"] {
            if let Some(items) = value.get(key).and_then(|m| m.as_array()) {
                let events = items
                    .iter()
                    .map(|item| stamp_whatsapp_event(item.clone(), &phone_number_id));
                produce_stamped(state, events);
            }
        }
    }

    Ok(())
}

/// Header carrying a partner webhook token. The same token is accepted as the
/// last path segment (`/<provider>/{account_id}/{token}`) for providers whose
/// webhook settings cannot add a header.
pub const WEBHOOK_TOKEN_HEADER: &str = "x-vlab-webhook-token";

/// A partner webhook body as JSON, or 400.
fn parse_json_body(provider: &str, account_id: &str, body: &[u8]) -> Result<Value, StatusCode> {
    serde_json::from_slice(body).map_err(|e| {
        error!(
            tag = "ERR",
            provider,
            account_id,
            line = e.line(),
            column = e.column(),
            "[ERR] webhook body is not JSON"
        );
        StatusCode::BAD_REQUEST
    })
}

/// Produces each stamped event; one that failed to stamp is logged and skipped.
fn produce_stamped<I>(state: &AppState, events: I)
where
    I: Iterator<Item = Result<(String, Vec<u8>), crate::event::EventError>>,
{
    for event in events {
        match event {
            Ok((user, bytes)) => state
                .producer
                .produce(&state.config.event_topic, user, bytes),
            Err(e) => error!(tag = "ERR", err = %e, "[ERR] stamp_whatsapp_event failed"),
        }
    }
}

/// The account of a partner-provider webhook (`/turn`, `/360dialog`), admitted
/// only when it presents `hex(HMAC-SHA256(PROVIDER_WEBHOOK_TOKEN_KEY, account_id))`
/// in the path or the header (the path wins when both are present).
///
/// Status codes are chosen for provider retry policies, where a 4xx ends
/// retries: 401 missing token, 403 wrong token. An unset key is our own
/// misconfiguration, so it answers 503 and the provider keeps retrying while it
/// is fixed. An unknown account cannot be told apart from a forged call.
pub struct PartnerAccount(pub String);

#[async_trait]
impl FromRequestParts<AppState> for PartnerAccount {
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, StatusCode> {
        let Path(params) = Path::<HashMap<String, String>>::from_request_parts(parts, state)
            .await
            .map_err(|_| StatusCode::NOT_FOUND)?;
        let account_id = params
            .get("account_id")
            .cloned()
            .ok_or(StatusCode::NOT_FOUND)?;
        let presented = params.get("token").map(String::as_str).or_else(|| {
            parts
                .headers
                .get(WEBHOOK_TOKEN_HEADER)
                .and_then(|v| v.to_str().ok())
        });

        let path = parts.uri.path().split('/').nth(1).unwrap_or("");
        match check_webhook_token(
            state.config.provider_webhook_token_key.as_deref(),
            &account_id,
            presented,
        ) {
            TokenCheck::Valid => Ok(PartnerAccount(account_id)),
            TokenCheck::NoKey => {
                error!(tag = "ERR", path, account_id = %account_id, "[ERR] webhook refused: PROVIDER_WEBHOOK_TOKEN_KEY is not set");
                Err(StatusCode::SERVICE_UNAVAILABLE)
            }
            TokenCheck::Missing => {
                error!(tag = "ERR", path, account_id = %account_id, "[ERR] webhook has no webhook token");
                Err(StatusCode::UNAUTHORIZED)
            }
            TokenCheck::Invalid => {
                error!(tag = "ERR", path, account_id = %account_id, "[ERR] webhook has a wrong webhook token");
                Err(StatusCode::FORBIDDEN)
            }
        }
    }
}

/// Handles Turn.io webhooks (POST /turn/{account_id}). Turn does not carry the
/// number in the payload, so the account comes from the URL.
pub async fn handle_turn(
    PartnerAccount(account_id): PartnerAccount,
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let subscription = headers
        .get("x-turn-hook-subscription")
        .map(|v| v.to_str().unwrap_or("<non-ascii>"));
    if !is_whatsapp_subscription(subscription) {
        warn!(
            tag = "DROP",
            account_id = %account_id,
            subscription = %subscription.map(label_str).unwrap_or_default(),
            "[DROP] turn webhook subscription is not whatsapp"
        );
        return StatusCode::OK;
    }

    let payload = match parse_json_body("turn", &account_id, &body) {
        Ok(v) => v,
        Err(status) => return status,
    };

    let events = turn_events(&payload, &account_id);
    if events.is_empty() {
        warn!(
            tag = "DROP",
            account_id = %account_id,
            "[DROP] turn webhook with no messages/statuses"
        );
    }

    produce_stamped(&state, events.into_iter());
    StatusCode::OK
}

/// Handles 360dialog webhooks (POST /360dialog/{account_id}). The body is Meta's
/// Cloud API webhook, processed as `/whatsapp` processes it, minus any change
/// for another account (`d360::retain_account_changes`). Mismatched changes are
/// answered 200: 360dialog's retries cannot fix a misconfigured URL, and a
/// growing retry queue slows the number.
pub async fn handle_d360(
    PartnerAccount(account_id): PartnerAccount,
    State(state): State<AppState>,
    body: Bytes,
) -> StatusCode {
    let payload = match parse_json_body("360dialog", &account_id, &body) {
        Ok(v) => v,
        Err(status) => return status,
    };

    let (payload, dropped) = retain_account_changes(&payload, &account_id);
    for other in dropped {
        error!(
            tag = "DROP",
            account_id = %account_id,
            other_account_id = %label_str(&other),
            "[DROP] 360dialog webhook carried a change for another phone_number_id; check the number's webhook URL"
        );
    }

    produce_whatsapp_body(&state, &payload).await;
    StatusCode::OK
}

/// Returns 200 once Kafka producer is ready, 503 before.
pub async fn health(State(state): State<AppState>) -> impl IntoResponse {
    if state.producer.is_ready() {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    }
}

/// Extracts the poster identity from request headers for error attribution.
/// Tries X-Vlab-Poster first, falls back to User-Agent, then "unknown".
fn get_poster_identity(headers: &HeaderMap) -> String {
    headers
        .get("x-vlab-poster")
        .and_then(|h| h.to_str().ok())
        .or_else(|| headers.get("user-agent").and_then(|h| h.to_str().ok()))
        .unwrap_or("unknown")
        .to_string()
}

/// Mirrors handleMessengerEvents. Processes entry.messaging[], entry.messaging_handovers[],
/// and entry.changes[field=message_template_status_update]. Always returns 200.
pub async fn handle_webhook(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let entries = match body.get("entry").and_then(|e| e.as_array()) {
        Some(e) => e.clone(),
        None => {
            warn!(
                tag = "DROP",
                object = %label(body.get("object")),
                "[DROP] webhook POST with no entry array"
            );
            return StatusCode::OK;
        }
    };

    for entry in &entries {
        // Per-entry error boundary: log and continue, matching JS try/catch behavior.
        if let Err(e) = process_entry(&state, entry).await {
            error!(tag = "ERR", err = %e, "[ERR] handleEvents failed");
        }
    }

    StatusCode::OK
}

async fn process_entry(state: &AppState, entry: &Value) -> Result<(), String> {
    let mut handled = false;

    for event_type in &["messaging", "messaging_handovers"] {
        if let Some(events) = entry.get(event_type).and_then(|e| e.as_array()) {
            handled = true;
            for event_data in events {
                // Log when account_id is not derivable (malformed webhook)
                if messenger_account_id(event_data).is_none() {
                    let reason = if event_data
                        .get("message")
                        .and_then(|m| m.get("is_echo"))
                        .and_then(|e| e.as_bool())
                        .unwrap_or(false)
                    {
                        "echo with no sender"
                    } else {
                        "no recipient"
                    };
                    warn!(
                        tag = "NO_CONVERSATION_MESSENGER",
                        reason,
                        entry_id = %label(entry.get("id")),
                        "[NO_CONVERSATION_MESSENGER] could not derive account_id"
                    );
                }

                match stamp_event(event_data.clone(), "messenger") {
                    Ok((user, bytes)) => {
                        state
                            .producer
                            .produce(&state.config.event_topic, user, bytes);
                    }
                    Err(e) => {
                        error!(tag = "ERR", err = %e, "[ERR] stamp_event failed");
                    }
                }
            }
        }
    }

    // Handover Protocol: when another app (e.g. the Page Inbox) holds thread
    // control, Meta delivers that thread's events in entry.standby instead of
    // entry.messaging. We deliberately don't process them — the state machine
    // must not advance on a thread we don't own — but dropping them silently
    // makes per-user webhook silence undiagnosable, so log each one.
    if let Some(events) = entry.get("standby").and_then(|e| e.as_array()) {
        handled = true;
        for _ in events {
            warn!(
                tag = "STANDBY",
                account_id = %label(entry.get("id")),
                "[STANDBY] dropped event for thread owned by another app"
            );
        }
    }

    if let Some(changes) = entry.get("changes").and_then(|c| c.as_array()) {
        handled = true;
        for change in changes {
            if change.get("field").and_then(|f| f.as_str())
                == Some("message_template_status_update")
            {
                if let Some(value) = change.get("value").cloned() {
                    let page_id = entry
                        .get("id")
                        .and_then(|id| id.as_str())
                        .unwrap_or("")
                        .to_string();
                    let client = state.http_client.clone();
                    let config = state.config.clone();
                    tokio::spawn(async move {
                        if let Err(e) =
                            handle_template_status_update(&client, &config, &page_id, &value).await
                        {
                            error!(tag = "ERR", err = %e, "[ERR] handleTemplateStatusUpdate failed");
                        }
                    });
                }
            } else {
                warn!(
                    tag = "DROP",
                    field = %label(change.get("field")),
                    account_id = %label(entry.get("id")),
                    "[DROP] unhandled webhook change"
                );
            }
        }
    }

    if !handled {
        warn!(
            tag = "DROP",
            account_id = %label(entry.get("id")),
            "[DROP] webhook entry with no processable payload"
        );
    }

    Ok(())
}

/// Mirrors handleSyntheticEvents. Stamps source='synthetic', timestamp=now_ms,
/// and account_id/platform when derivable. The 400 is gated by
/// SYNTHETIC_REQUIRE_CONVERSATION.
///
/// Always rejects missing `user` with 400 (malformed POST, not a server error).
///
/// When SYNTHETIC_REQUIRE_CONVERSATION is off (default): missing account_id/platform
/// are accepted with warn log, but logged distinctly so we can count them.
///
/// When SYNTHETIC_REQUIRE_CONVERSATION is on: missing account_id or platform
/// returns 400 with error log (no Kafka produce).
pub async fn handle_synthetic(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let poster = get_poster_identity(&headers);

    // Validate what fields are missing
    let missing = validate_synthetic_request(&body);
    let event_type = body
        .get("event")
        .and_then(|e| e.get("type"))
        .and_then(|t| t.as_str())
        .unwrap_or("unknown");

    // Missing user is always 400 — it's a malformed POST, not a server error
    if missing.user {
        error!(
            tag = "NO_USER",
            poster = %poster,
            event_type = %event_type,
            "[NO_USER] /synthetic event has no user"
        );
        return StatusCode::BAD_REQUEST;
    }

    // Check the gate for account_id and platform
    if state.config.synthetic_require_conversation {
        // Gate ON: reject if account_id or platform missing
        if missing.account_id || missing.platform {
            error!(
                tag = "NO_CONVERSATION",
                poster = %poster,
                event_type = %event_type,
                missing = %missing,
                "[NO_CONVERSATION] /synthetic is missing conversation fields"
            );
            return StatusCode::BAD_REQUEST;
        }
    } else {
        // Gate OFF: warn if account_id or platform are missing (but don't reject)
        if missing.account_id || missing.platform {
            warn!(
                tag = "INCOMPLETE_CONVERSATION",
                poster = %poster,
                event_type = %event_type,
                missing = %missing,
                "[INCOMPLETE_CONVERSATION] /synthetic is missing conversation fields"
            );
        }
    }

    // Read the user through the same total function the validation used, so there
    // is no second reader that can disagree with the first and no panic path in an
    // HTTP handler. `missing.user` above already rejected the None case; hermes is
    // the single ingester, so a panic here would drop webhooks.
    let user = match synthetic_user(&body) {
        Some(u) => u,
        None => return StatusCode::BAD_REQUEST,
    };

    let now_ms = now_ms();

    let mut message = body;
    message["source"] = Value::String("synthetic".to_string());
    message["timestamp"] = Value::Number(now_ms.into());

    // Stamp account_id and platform when derivable
    if let Some(account_id) = synthetic_account_id(&message) {
        message["account_id"] = Value::String(account_id);
    }
    if let Some(platform) = synthetic_platform(&message) {
        message["platform"] = Value::String(platform);
    }

    let bytes = serde_json::to_vec(&message).expect("serialization is infallible");
    state
        .producer
        .produce(&state.config.event_topic, user, bytes);

    StatusCode::OK
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

/// Handles moviehouse video events (POST /video-events), the route browser
/// clients post to; /synthetic is for in-cluster posters. Validation and the
/// record are built by `video_event::build_video_event`; this only logs,
/// produces and answers.
pub async fn handle_video_event(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> StatusCode {
    let value_type = body
        .pointer("/event/value/type")
        .and_then(Value::as_str)
        .map(|t| t.chars().take(64).collect::<String>());

    let event = match build_video_event(body, now_ms(), state.config.synthetic_require_conversation)
    {
        Ok(ev) => ev,
        Err(reason) => {
            warn!(
                tag = "VIDEO_EVENT_REJECTED",
                reason = %reason,
                event_value_type = ?value_type,
                "[VIDEO_EVENT_REJECTED] video event rejected"
            );
            return StatusCode::BAD_REQUEST;
        }
    };

    if event.is_incomplete_conversation() {
        warn!(
            tag = "INCOMPLETE_CONVERSATION",
            event_value_type = ?value_type,
            "[INCOMPLETE_CONVERSATION] /video-events is missing account_id/platform"
        );
    }

    let bytes = serde_json::to_vec(&event.message).expect("serialization is infallible");
    state
        .producer
        .produce(&state.config.event_topic, event.key, bytes);
    StatusCode::OK
}
