//! Turn.io webhook translation. Turn delivers the on-premise WhatsApp shape
//! (top-level `messages[]` / `statuses[]`, no `entry[].changes[].value`
//! envelope and no `metadata.phone_number_id`). Each item is turned into the
//! Cloud API item that POST /whatsapp would have stamped, with the account
//! taken from the URL, so nothing downstream can tell a Turn number apart.

use serde_json::Value;

use crate::event::{stamp_whatsapp_event, EventError};

/// Turn sends inbound messages and statuses under the `whatsapp` subscription.
/// An absent header is treated as `whatsapp`.
pub fn is_whatsapp_subscription(header: Option<&str>) -> bool {
    header.map_or(true, |h| h.trim().eq_ignore_ascii_case("whatsapp"))
}

/// Rewrites one Turn status item to the Cloud API shape: Turn may carry the
/// recipient only at `message.recipient_id`, while stamping and every consumer
/// read the top-level `recipient_id`.
fn cloud_status(mut status: Value) -> Value {
    if status.get("recipient_id").is_none() {
        if let Some(recipient) = status
            .get("message")
            .and_then(|m| m.get("recipient_id"))
            .cloned()
        {
            status["recipient_id"] = recipient;
        }
    }
    status
}

/// The Cloud-shaped items in a Turn body, messages first then statuses, the
/// same order POST /whatsapp walks a change value in.
pub fn cloud_items(body: &Value) -> Vec<Value> {
    let items = |key: &str| {
        body.get(key)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    items("messages")
        .into_iter()
        .chain(items("statuses").into_iter().map(cloud_status))
        .collect()
}

/// One stamped event (Kafka key, payload) per item, exactly as POST /whatsapp
/// stamps it with `phone_number_id = account_id`.
pub fn turn_events(body: &Value, account_id: &str) -> Vec<Result<(String, Vec<u8>), EventError>> {
    cloud_items(body)
        .into_iter()
        .map(|item| stamp_whatsapp_event(item, account_id))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ACCOUNT: &str = "ACCOUNT_1";

    fn stamped(body: Value) -> Vec<(String, Value)> {
        turn_events(&body, ACCOUNT)
            .into_iter()
            .map(|r| {
                let (key, bytes) = r.expect("stamps");
                (key, serde_json::from_slice(&bytes).unwrap())
            })
            .collect()
    }

    fn only(body: Value) -> (String, Value) {
        let mut events = stamped(body);
        assert_eq!(events.len(), 1);
        events.remove(0)
    }

    /// What POST /whatsapp produces for the same item.
    fn via_whatsapp(item: Value) -> (String, Value) {
        let (key, bytes) = stamp_whatsapp_event(item, ACCOUNT).unwrap();
        (key, serde_json::from_slice(&bytes).unwrap())
    }

    fn assert_stamped_for_account(event: &Value) {
        assert_eq!(event["source"], "whatsapp");
        assert_eq!(event["platform"], "whatsapp");
        assert_eq!(event["phone_number_id"], ACCOUNT);
        assert_eq!(event["account_id"], ACCOUNT);
    }

    #[test]
    fn subscription_header() {
        assert!(is_whatsapp_subscription(None));
        assert!(is_whatsapp_subscription(Some("whatsapp")));
        assert!(is_whatsapp_subscription(Some("WhatsApp")));
        assert!(!is_whatsapp_subscription(Some("turn")));
        assert!(!is_whatsapp_subscription(Some("journey_outbound")));
        assert!(!is_whatsapp_subscription(Some("channel")));
        assert!(!is_whatsapp_subscription(Some("")));
    }

    #[test]
    fn text_message() {
        let msg = json!({
            "from": "27123456789",
            "id": "wamid.text",
            "timestamp": "1640995200",
            "type": "text",
            "text": { "body": "hello" }
        });
        let (key, event) = only(json!({
            "contacts": [{ "profile": { "name": "Tester" }, "wa_id": "27123456789" }],
            "messages": [msg.clone()]
        }));
        assert_eq!(key, "27123456789");
        assert_stamped_for_account(&event);
        assert_eq!(event["text"]["body"], "hello");
        assert_eq!(event["timestamp"], json!(1_640_995_200_000_i64));
        assert_eq!((key, event), via_whatsapp(msg));
    }

    #[test]
    fn interactive_button_reply() {
        let msg = json!({
            "from": "27123456789",
            "id": "wamid.btn",
            "timestamp": "1640995200",
            "type": "interactive",
            "context": { "from": "15550001111", "id": "wamid.question" },
            "interactive": {
                "type": "button_reply",
                "button_reply": { "id": "opt_yes", "title": "Yes" }
            }
        });
        let (key, event) = only(json!({ "messages": [msg.clone()] }));
        assert_stamped_for_account(&event);
        assert_eq!(event["interactive"]["button_reply"]["id"], "opt_yes");
        assert_eq!(event["context"]["id"], "wamid.question");
        assert_eq!((key, event), via_whatsapp(msg));
    }

    #[test]
    fn interactive_list_reply() {
        let msg = json!({
            "from": "27123456789",
            "id": "wamid.list",
            "timestamp": "1640995200",
            "type": "interactive",
            "interactive": {
                "type": "list_reply",
                "list_reply": { "id": "row_2", "title": "Two", "description": "second" }
            }
        });
        let (key, event) = only(json!({ "messages": [msg.clone()] }));
        assert_stamped_for_account(&event);
        assert_eq!(event["interactive"]["list_reply"]["id"], "row_2");
        assert_eq!((key, event), via_whatsapp(msg));
    }

    #[test]
    fn referral_on_first_message_passes_through() {
        let msg = json!({
            "from": "27123456789",
            "id": "wamid.ref",
            "timestamp": "1640995200",
            "type": "text",
            "text": { "body": "Hi! I saw your ad" },
            "referral": {
                "source_url": "https://fb.me/abc",
                "source_type": "ad",
                "source_id": "120200000000001",
                "headline": "Take our survey",
                "ctwa_clid": "clid-1",
                "ref": "form.short1"
            }
        });
        let (key, event) = only(json!({ "messages": [msg.clone()] }));
        assert_stamped_for_account(&event);
        assert_eq!(event["referral"]["source_id"], "120200000000001");
        assert_eq!(event["referral"]["ref"], "form.short1");
        assert_eq!((key, event), via_whatsapp(msg));
    }

    #[test]
    fn status_delivered() {
        let status = json!({
            "id": "wamid.out",
            "status": "delivered",
            "timestamp": "1640995200",
            "recipient_id": "27123456789"
        });
        let (key, event) = only(json!({ "statuses": [status.clone()] }));
        assert_eq!(key, "27123456789");
        assert_stamped_for_account(&event);
        assert_eq!(event["status"], "delivered");
        assert_eq!((key, event), via_whatsapp(status));
    }

    #[test]
    fn status_failed_keeps_errors() {
        let status = json!({
            "id": "wamid.out",
            "status": "failed",
            "timestamp": "1640995200",
            "recipient_id": "27123456789",
            "errors": [{
                "code": 131026,
                "title": "Message undeliverable",
                "details": "Recipient is not a valid WhatsApp user"
            }]
        });
        let (key, event) = only(json!({ "statuses": [status.clone()] }));
        assert_stamped_for_account(&event);
        assert_eq!(event["status"], "failed");
        assert_eq!(event["errors"][0]["code"], 131026);
        assert_eq!((key, event), via_whatsapp(status));
    }

    #[test]
    fn status_with_only_nested_recipient_is_lifted() {
        let (key, event) = only(json!({
            "statuses": [{
                "id": "wamid.out",
                "status": "read",
                "timestamp": "1640995200",
                "message": { "recipient_id": "27123456789" }
            }]
        }));
        assert_eq!(key, "27123456789");
        assert_stamped_for_account(&event);
        assert_eq!(event["recipient_id"], "27123456789");
    }

    #[test]
    fn top_level_recipient_wins_over_nested() {
        let (key, _) = only(json!({
            "statuses": [{
                "id": "wamid.out",
                "status": "sent",
                "recipient_id": "111",
                "message": { "recipient_id": "222" }
            }]
        }));
        assert_eq!(key, "111");
    }

    #[test]
    fn messages_then_statuses_in_order() {
        let keys: Vec<String> = stamped(json!({
            "statuses": [{ "id": "s", "status": "sent", "recipient_id": "3" }],
            "messages": [
                { "from": "1", "id": "a", "type": "text", "text": { "body": "x" } },
                { "from": "2", "id": "b", "type": "text", "text": { "body": "y" } }
            ]
        }))
        .into_iter()
        .map(|(k, _)| k)
        .collect();
        assert_eq!(keys, vec!["1", "2", "3"]);
    }

    #[test]
    fn item_without_user_is_an_error_and_empty_body_is_nothing() {
        let results = turn_events(
            &json!({ "statuses": [{ "id": "s", "status": "sent" }] }),
            ACCOUNT,
        );
        assert_eq!(results.len(), 1);
        assert!(results[0].is_err());
        assert!(turn_events(&json!({}), ACCOUNT).is_empty());
        assert!(turn_events(&json!({ "contacts": [] }), ACCOUNT).is_empty());
    }
}
