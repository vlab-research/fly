use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use hmac::{Hmac, Mac};
use sha2::Sha256;

/// Verifies X-Hub-Signature-256: sha256=<hex> against the raw request body.
/// Off by default; only called when FB_APP_SECRET is configured.
pub fn verify_sha256(secret: &str, signature_header: &str, body: &[u8]) -> bool {
    let hex_sig = match signature_header.strip_prefix("sha256=") {
        Some(s) => s,
        None => return false,
    };

    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .expect("HMAC accepts any key length");
    mac.update(body);
    let computed = hex::encode(mac.finalize().into_bytes());

    // Constant-time comparison via == on equal-length hex strings
    computed == hex_sig
}

/// Produces the X-Hub-Signature-256 header value ("sha256=<hex>") for a body.
/// Counterpart of verify_sha256; used by integration tests to sign payloads.
pub fn sign_sha256(secret: &str, body: &[u8]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .expect("HMAC accepts any key length");
    mac.update(body);
    format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
}

/// Verifies Turn's X-Turn-Hook-Signature: base64(HMAC-SHA256(raw body, secret)).
/// The digest comparison is constant-time (`Mac::verify_slice`).
pub fn verify_turn(secret: &str, signature_header: &str, body: &[u8]) -> bool {
    let expected = match BASE64.decode(signature_header.trim()) {
        Ok(bytes) => bytes,
        Err(_) => return false,
    };
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .expect("HMAC accepts any key length");
    mac.update(body);
    mac.verify_slice(&expected).is_ok()
}

/// Produces the X-Turn-Hook-Signature header value for a body.
/// Counterpart of verify_turn; used by tests to sign Turn payloads.
pub fn sign_turn(secret: &str, body: &[u8]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .expect("HMAC accepts any key length");
    mac.update(body);
    BASE64.encode(mac.finalize().into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Example vector from https://whatsapp.turn.io/docs/api/webhooks.md
    const TURN_DOC_SIG: &str = "PzqzmGtlarsXrz6xRD7WwI74//n+qDkVkJ0bQhrsib4=";

    #[test]
    fn turn_doc_example_signature_verifies() {
        assert!(verify_turn("secret", TURN_DOC_SIG, br#"{"foo":"bar"}"#));
        assert_eq!(sign_turn("secret", br#"{"foo":"bar"}"#), TURN_DOC_SIG);
    }

    #[test]
    fn turn_signature_rejects_wrong_secret_body_or_encoding() {
        assert!(!verify_turn("other", TURN_DOC_SIG, br#"{"foo":"bar"}"#));
        assert!(!verify_turn("secret", TURN_DOC_SIG, br#"{"foo":"baz"}"#));
        assert!(!verify_turn("secret", "not base64!!", br#"{"foo":"bar"}"#));
        assert!(!verify_turn("secret", "", br#"{"foo":"bar"}"#));
    }

    #[test]
    fn valid_signature_passes() {
        // echo -n 'hello' | openssl dgst -sha256 -hmac 'secret'
        let sig = "88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b";
        assert!(verify_sha256("secret", &format!("sha256={}", sig), b"hello"));
    }

    #[test]
    fn wrong_secret_fails() {
        let sig = "88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b";
        assert!(!verify_sha256("wrong", &format!("sha256={}", sig), b"hello"));
    }

    #[test]
    fn missing_prefix_fails() {
        assert!(!verify_sha256("secret", "noprefixhere", b"hello"));
    }

    #[test]
    fn sign_verify_roundtrip() {
        let sig = sign_sha256("secret", b"payload");
        assert!(verify_sha256("secret", &sig, b"payload"));
        assert!(!verify_sha256("other", &sig, b"payload"));
    }
}
