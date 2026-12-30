use axum::http::{header, HeaderMap, HeaderValue};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::config::{is_local_host, Config};
use crate::error::AppError;

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

pub fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn b64url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn b64url_decode(value: &str) -> Result<Vec<u8>, AppError> {
    URL_SAFE_NO_PAD
        .decode(value)
        .or_else(|_| URL_SAFE_NO_PAD.decode(value.trim_end_matches('=')))
        .map_err(|_| AppError::new(400, "Invalid request body"))
}

pub fn clean_text(value: Option<&str>, max_length: usize, required: bool) -> Result<String, AppError> {
    let Some(value) = value else {
        if required {
            return Err(AppError::new(400, "This field is required"));
        }
        return Ok(String::new());
    };
    let text = value.trim();
    if required && text.is_empty() {
        return Err(AppError::new(400, "This field is required"));
    }
    if text.len() > max_length {
        return Err(AppError::new(400, format!("Keep this under {max_length} characters")));
    }
    Ok(text.to_string())
}

pub fn is_email(value: &str) -> bool {
    value.len() <= 254
        && value.contains('@')
        && !value.contains(char::is_whitespace)
        && value.split_once('@').is_some_and(|(local, host)| {
            !local.is_empty() && host.contains('.') && !host.starts_with('.') && !host.ends_with('.')
        })
}

pub fn client_ip(headers: &HeaderMap) -> String {
    // shortcut: trusts X-Forwarded-For, only safe behind the local reverse proxy
    headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("local")
        .to_string()
}

pub fn request_origin(headers: &HeaderMap, config: &Config) -> String {
    if let Some(origin) = &config.app_origin {
        return origin.trim_end_matches('/').to_string();
    }
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("localhost");
    if is_local_host(host) {
        return format!("http://{host}");
    }
    "http://localhost:8080".into()
}

pub fn https_origin(origin: &str) -> bool {
    origin.starts_with("https:")
}

pub fn session_cookie_name(origin: &str) -> &'static str {
    if https_origin(origin) {
        "__Host-rc_session"
    } else {
        "rc_session"
    }
}

pub fn challenge_cookie_name(origin: &str) -> &'static str {
    if https_origin(origin) {
        "__Host-rc_pk"
    } else {
        "rc_pk"
    }
}

pub fn make_cookie(origin: &str, name: &str, value: &str, max_age: i64) -> HeaderValue {
    let secure = if https_origin(origin) { "; Secure" } else { "" };
    let cookie = format!("{name}={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax{secure}");
    HeaderValue::from_str(&cookie).expect("cookie is ascii")
}

pub fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let header = headers.get(header::COOKIE)?.to_str().ok()?;
    for part in header.split(';') {
        let (key, value) = part.trim().split_once('=')?;
        if key == name {
            return Some(value.to_string());
        }
    }
    None
}

pub fn session_token(headers: &HeaderMap, origin: &str) -> Option<String> {
    if let Some(token) = cookie_value(headers, "__Host-rc_session") {
        return Some(token);
    }
    if origin.starts_with("http://") {
        return cookie_value(headers, "rc_session");
    }
    None
}

/// Local path only. Rejects scheme-relative and backslash tricks.
pub fn safe_next(value: Option<&str>) -> String {
    let Some(value) = value else {
        return "/home".into();
    };
    if !value.starts_with('/')
        || value.starts_with("//")
        || value.contains('\\')
        || value.bytes().any(|byte| byte.is_ascii_control())
    {
        return "/home".into();
    }
    value.to_string()
}

pub fn iso(ms: Option<i64>) -> String {
    let Some(ms) = ms else {
        return String::new();
    };
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|time| time.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::safe_next;

    #[test]
    fn safe_next_rejects_control_character_redirects() {
        for value in ["/\n/evil.example", "/\t/evil.example", "/\r/evil.example", "/\0/evil.example"] {
            assert_eq!(safe_next(Some(value)), "/home", "{value:?}");
        }
        assert_eq!(safe_next(Some("/editor/ln_1?ply=2#move")), "/editor/ln_1?ply=2#move");
        assert_eq!(safe_next(Some("//evil.example")), "/home");
        assert_eq!(safe_next(Some("/\\evil.example")), "/home");
    }
}
