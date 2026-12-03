use serde_json::Value;

/// 360dialog delivers Meta's Cloud API webhook body unchanged, so hermes processes
/// it exactly as `/whatsapp` does. The one addition: a change may only speak for
/// the account its URL names. A change whose `metadata.phone_number_id` differs
/// (or is absent) means a webhook pointed at the wrong URL, and producing it
/// would put the participant's messages into another account's conversation.
///
/// Returns the body with those changes removed, and the `phone_number_id` of each
/// removed change (`""` when absent) for logging. Entries are kept even when
/// left with no changes; the shared entry walk logs and skips them.
pub fn retain_account_changes(body: &Value, account_id: &str) -> (Value, Vec<String>) {
    let mut kept = body.clone();
    let mut dropped = Vec::new();

    let entries = kept.get_mut("entry").and_then(Value::as_array_mut);
    for entry in entries.into_iter().flatten() {
        if let Some(changes) = entry.get_mut("changes").and_then(Value::as_array_mut) {
            changes.retain(|change| {
                let id = phone_number_id(change);
                if id == account_id {
                    true
                } else {
                    dropped.push(id.to_string());
                    false
                }
            });
        }
    }

    (kept, dropped)
}

fn phone_number_id(change: &Value) -> &str {
    change
        .pointer("/value/metadata/phone_number_id")
        .and_then(Value::as_str)
        .unwrap_or("")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn change(pnid: Option<&str>, msg_id: &str) -> Value {
        let mut value = json!({ "messaging_product": "whatsapp", "messages": [{ "id": msg_id }] });
        if let Some(id) = pnid {
            value["metadata"] = json!({ "phone_number_id": id });
        }
        json!({ "field": "messages", "value": value })
    }

    #[test]
    fn keeps_changes_for_the_account_unchanged() {
        let body = json!({
            "object": "whatsapp_business_account",
            "entry": [{ "id": "waba", "changes": [change(Some("111"), "m1"), change(Some("111"), "m2")] }]
        });
        let (kept, dropped) = retain_account_changes(&body, "111");
        assert_eq!(kept, body);
        assert!(dropped.is_empty());
    }

    #[test]
    fn drops_changes_for_another_or_no_account() {
        let body = json!({
            "entry": [
                { "changes": [change(Some("111"), "m1"), change(Some("222"), "m2")] },
                { "changes": [change(None, "m3")] }
            ]
        });
        let (kept, dropped) = retain_account_changes(&body, "111");
        assert_eq!(
            kept,
            json!({ "entry": [{ "changes": [change(Some("111"), "m1")] }, { "changes": [] }] })
        );
        assert_eq!(dropped, vec!["222".to_string(), "".to_string()]);
    }

    #[test]
    fn body_without_entries_passes_through() {
        let body = json!({ "foo": "bar" });
        let (kept, dropped) = retain_account_changes(&body, "111");
        assert_eq!(kept, body);
        assert!(dropped.is_empty());
    }
}
