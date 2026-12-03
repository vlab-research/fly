use hmac::{Hmac, Mac};
use sha2::Sha256;

fn hmac_sha256(key: &str, data: &[u8]) -> Hmac<Sha256> {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("HMAC accepts any key length");
    mac.update(data);
    mac
}

/// Constant-time check that `hex_digest` is HMAC-SHA256(key, data). Hex of either
/// case; anything that is not hex fails.
fn verify_hex(key: &str, data: &[u8], hex_digest: &str) -> bool {
    match hex::decode(hex_digest) {
        Ok(expected) => hmac_sha256(key, data).verify_slice(&expected).is_ok(),
        Err(_) => false,
    }
}

/// Verifies X-Hub-Signature-256: sha256=<hex> against the raw request body.
/// Off by default; only called when FB_APP_SECRET is configured.
pub fn verify_sha256(secret: &str, signature_header: &str, body: &[u8]) -> bool {
    signature_header
        .strip_prefix("sha256=")
        .map(|hex_sig| verify_hex(secret, body, hex_sig))
        .unwrap_or(false)
}

/// Produces the X-Hub-Signature-256 header value ("sha256=<hex>") for a body.
/// Counterpart of verify_sha256; used by integration tests to sign payloads.
pub fn sign_sha256(secret: &str, body: &[u8]) -> String {
    format!(
        "sha256={}",
        hex::encode(hmac_sha256(secret, body).finalize().into_bytes())
    )
}

/// The webhook token for a partner-provider account: lowercase
/// hex(HMAC-SHA256(key, account_id)). One key serves every account and provider,
/// so connecting a number needs no new secret in hermes.
/// `devops/provider-webhook-token.sh` computes the same value for operators.
pub fn webhook_token(key: &str, account_id: &str) -> String {
    hex::encode(
        hmac_sha256(key, account_id.as_bytes())
            .finalize()
            .into_bytes(),
    )
}

/// Outcome of checking a partner webhook token, before any status code is chosen.
#[derive(Debug, PartialEq, Eq)]
pub enum TokenCheck {
    Valid,
    /// No key configured, so no token can be valid.
    NoKey,
    Missing,
    Invalid,
}

/// Checks `presented` against the token derived for `account_id`, in constant time.
pub fn check_webhook_token(
    key: Option<&str>,
    account_id: &str,
    presented: Option<&str>,
) -> TokenCheck {
    match (key, presented.map(str::trim)) {
        (None, _) => TokenCheck::NoKey,
        (Some(_), None) | (Some(_), Some("")) => TokenCheck::Missing,
        (Some(k), Some(t)) if verify_hex(k, account_id.as_bytes(), t) => TokenCheck::Valid,
        (Some(_), Some(_)) => TokenCheck::Invalid,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_signature_passes() {
        // echo -n 'hello' | openssl dgst -sha256 -hmac 'secret'
        let sig = "88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b";
        assert!(verify_sha256(
            "secret",
            &format!("sha256={}", sig),
            b"hello"
        ));
        assert!(verify_sha256(
            "secret",
            &format!("sha256={}", sig.to_uppercase()),
            b"hello"
        ));
    }

    #[test]
    fn wrong_secret_fails() {
        let sig = "88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b";
        assert!(!verify_sha256(
            "wrong",
            &format!("sha256={}", sig),
            b"hello"
        ));
    }

    #[test]
    fn missing_prefix_truncated_or_non_hex_fails() {
        let sig = "88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b";
        assert!(!verify_sha256("secret", sig, b"hello"));
        assert!(!verify_sha256(
            "secret",
            &format!("sha256={}", &sig[..62]),
            b"hello"
        ));
        assert!(!verify_sha256("secret", "sha256=zz", b"hello"));
        assert!(!verify_sha256("secret", "sha256=", b"hello"));
    }

    #[test]
    fn sign_verify_roundtrip() {
        let sig = sign_sha256("secret", b"payload");
        assert!(verify_sha256("secret", &sig, b"payload"));
        assert!(!verify_sha256("other", &sig, b"payload"));
    }

    // printf %s 108760574464144 | openssl dgst -sha256 -hmac test-key
    // devops/provider-webhook-token.sh and dashboard-server's webhookToken
    // (utils/d360/d360.test.js) must produce this same value: dashboard-server
    // sets the token on the provider and hermes checks it.
    const TOKEN_VECTOR: &str = "f3f1eb5b5d0d564d8ce5c332ac23398d03121dd33c155750e77f586a18746b74";

    #[test]
    fn webhook_token_matches_openssl() {
        assert_eq!(webhook_token("test-key", "108760574464144"), TOKEN_VECTOR);
    }

    #[test]
    fn webhook_token_check_outcomes() {
        let key = Some("test-key");
        let token = webhook_token("test-key", "acct");
        assert_eq!(
            check_webhook_token(key, "acct", Some(&token)),
            TokenCheck::Valid
        );
        assert_eq!(
            check_webhook_token(key, "acct", Some(&token.to_uppercase())),
            TokenCheck::Valid
        );
        assert_eq!(check_webhook_token(key, "acct", None), TokenCheck::Missing);
        assert_eq!(
            check_webhook_token(key, "acct", Some(" ")),
            TokenCheck::Missing
        );
        assert_eq!(
            check_webhook_token(key, "other", Some(&token)),
            TokenCheck::Invalid
        );
        assert_eq!(
            check_webhook_token(Some("other-key"), "acct", Some(&token)),
            TokenCheck::Invalid
        );
        assert_eq!(
            check_webhook_token(key, "acct", Some("not hex")),
            TokenCheck::Invalid
        );
        assert_eq!(
            check_webhook_token(key, "acct", Some(&token[..62])),
            TokenCheck::Invalid
        );
        assert_eq!(
            check_webhook_token(None, "acct", Some(&token)),
            TokenCheck::NoKey
        );
    }
}
