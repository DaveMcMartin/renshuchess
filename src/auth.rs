use std::sync::Mutex;
use std::time::Duration;

use axum::http::{HeaderMap, HeaderValue};
use serde::Deserialize;
use serde_json::json;
use sqlx::{Sqlite, SqlitePool, Transaction};
use webauthn_rs_core::proto::{
    AttestationFormat, AuthenticationState, AuthenticatorTransport, COSEKey, COSEKeyType, Credential,
    ECDSACurve, EDDSACurve,
    ParsedAttestation, PublicKeyCredential, RegisterPublicKeyCredential, RegisteredExtensions,
    RegistrationState, UserVerificationPolicy,
};
use webauthn_rs_core::error::WebauthnError;
use webauthn_rs_core::WebauthnCore;

use crate::config::Config;
use crate::email::{send_magic_link, SentMail};
use crate::error::{is_unique, AppError};
use crate::util::{
    b64url_decode, b64url_encode, challenge_cookie_name, clean_text, client_ip, cookie_value, is_email,
    make_cookie, now_ms, random_hex, random_token, session_cookie_name, session_token, sha256_hex,
};

const SESSION_SECONDS: i64 = 60 * 60 * 24 * 30;
const MAGIC_SECONDS: i64 = 60 * 15;
const MAX_PASSKEYS: i64 = 10;

#[derive(Clone, Debug)]
pub struct User {
    pub id: String,
    pub name: String,
    pub email: String,
    pub webauthn_user_id: String,
}

#[derive(Debug, Deserialize)]
struct PasskeyBody {
    response: serde_json::Value,
}

pub async fn rate_limit(db: &SqlitePool, key: &str, limit: i64, window_ms: i64) -> Result<bool, AppError> {
    let now = now_ms();
    let window_start = now - now.rem_euclid(window_ms);
    let count: i64 = sqlx::query_scalar(
        "INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
         ON CONFLICT(key) DO UPDATE SET
           count = CASE WHEN window_start = excluded.window_start THEN count + 1 ELSE 1 END,
           window_start = excluded.window_start
         RETURNING count",
    )
    .bind(key)
    .bind(window_start)
    .fetch_one(db)
    .await?;
    Ok(count <= limit)
}

pub fn webauthn(config: &Config) -> Result<WebauthnCore, AppError> {
    let origin = config
        .app_origin
        .clone()
        .unwrap_or_else(|| "http://localhost:8080".into());
    let url = url::Url::parse(&origin).map_err(|_| AppError::new(500, "APP_ORIGIN is invalid"))?;
    let rp_id = url.host_str().unwrap_or("localhost").to_string();
    let allow_any_port = rp_id == "localhost";
    Ok(WebauthnCore::new_unsafe_experts_only(
        &config.rp_name,
        &rp_id,
        vec![url],
        Duration::from_secs(300),
        Some(false),
        Some(allow_any_port),
    ))
}

pub async fn current_user(db: &SqlitePool, headers: &HeaderMap, origin: &str) -> Result<Option<User>, AppError> {
    let Some(token) = session_token(headers, origin) else {
        return Ok(None);
    };
    let row = sqlx::query_as::<_, UserRow>(
        "SELECT u.id, u.name, u.email, u.webauthn_user_id
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id = ? AND s.expires_at > ?",
    )
    .bind(sha256_hex(&token))
    .bind(now_ms())
    .fetch_optional(db)
    .await?;
    Ok(row.map(Into::into))
}

pub async fn require_user(db: &SqlitePool, headers: &HeaderMap, origin: &str) -> Result<User, AppError> {
    current_user(db, headers, origin)
        .await?
        .ok_or_else(|| AppError::new(401, "Please sign in"))
}

pub async fn request_link(
    db: &SqlitePool,
    config: &Config,
    outbox: &Mutex<Vec<SentMail>>,
    headers: &HeaderMap,
    email: &str,
    name: Option<&str>,
    origin: &str,
) -> Result<(), AppError> {
    let signup = name.is_some();
    let name = if signup {
        clean_text(name, 50, true)?
    } else {
        String::new()
    };
    let email = clean_text(Some(email), 254, true)?.to_lowercase();
    if !is_email(&email) {
        return Err(AppError::new(400, "Enter a valid email address"));
    }
    let ip = client_ip(headers);
    if !rate_limit(db, &format!("link-ip:{ip}"), 10, 15 * 60 * 1000).await? {
        return Err(AppError::new(429, "Too many requests, please try again later"));
    }
    if !rate_limit(db, &format!("link-email:{email}"), 3, 15 * 60 * 1000).await? {
        return Err(AppError::new(429, "Too many sign-in links requested, please wait a few minutes"));
    }

    if !rate_limit(db, "mail-global", config.mail_daily_cap, 24 * 60 * 60 * 1000).await? {
        return Err(AppError::new(429, "Too many requests, please try again later"));
    }
    let existing: Option<(String,)> = sqlx::query_as("SELECT id FROM users WHERE email = ?")
        .bind(&email)
        .fetch_optional(db)
        .await?;
    if existing.is_none() && !signup {
        return Ok(());
    }

    let user_id = if let Some((id,)) = existing {
        id
    } else {
        let id = format!("usr_{}", random_hex(10));
        sqlx::query(
            "INSERT INTO users (id, name, email, webauthn_user_id, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&name)
        .bind(&email)
        .bind(random_hex(16))
        .bind(now_ms())
        .execute(db)
        .await?;
        id
    };

    let token = random_token(32);
    let now = now_ms();
    sqlx::query(
        "INSERT INTO magic_tokens (id, user_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(sha256_hex(&token))
    .bind(&user_id)
    .bind(&email)
    .bind(now)
    .bind(now + MAGIC_SECONDS * 1000)
    .execute(db)
    .await?;

    let link = format!("{origin}/api/auth/magic?token={}", urlencoding(&token));
    send_magic_link(config, outbox, &email, &link).await?;
    Ok(())
}

pub async fn magic_email(db: &SqlitePool, token: &str) -> Result<Option<String>, AppError> {
    if token.is_empty() {
        return Ok(None);
    }
    let email = sqlx::query_scalar::<_, String>(
        "SELECT u.email FROM magic_tokens t JOIN users u ON u.id = t.user_id
         WHERE t.id = ? AND t.used_at IS NULL AND t.expires_at > ?",
    )
    .bind(sha256_hex(token))
    .bind(now_ms())
    .fetch_optional(db)
    .await?;
    Ok(email)
}

pub async fn verify_magic(db: &SqlitePool, token: &str, origin: &str) -> Result<Option<HeaderValue>, AppError> {
    if token.is_empty() {
        return Ok(None);
    }
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let now = now_ms();
    let row: Option<(String,)> = sqlx::query_as(
        "UPDATE magic_tokens SET used_at = ?
         WHERE id = ? AND used_at IS NULL AND expires_at > ?
         RETURNING user_id",
    )
    .bind(now)
    .bind(sha256_hex(token))
    .bind(now)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((user_id,)) = row else {
        tx.rollback().await?;
        return Ok(None);
    };
    sqlx::query("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?")
        .bind(now)
        .bind(&user_id)
        .execute(&mut *tx)
        .await?;
    let session = create_session(&mut tx, origin, &user_id).await?;
    tx.commit().await?;
    Ok(Some(session))
}

pub async fn logout(db: &SqlitePool, headers: &HeaderMap, origin: &str) -> Result<HeaderValue, AppError> {
    if let Some(token) = session_token(headers, origin) {
        sqlx::query("DELETE FROM sessions WHERE id = ?")
            .bind(sha256_hex(&token))
            .execute(db)
            .await?;
    }
    Ok(make_cookie(origin, session_cookie_name(origin), "", 0))
}

pub async fn register_options(
    db: &SqlitePool,
    webauthn: &WebauthnCore,
    user: &User,
    origin: &str,
) -> Result<(serde_json::Value, HeaderValue), AppError> {
    let existing = sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT credential_id, transports FROM passkeys WHERE user_id = ?",
    )
    .bind(&user.id)
    .fetch_all(db)
    .await?;
    if existing.len() as i64 >= MAX_PASSKEYS {
        return Err(AppError::new(400, "You already have the maximum number of passkeys"));
    }
    let exclude = existing
        .iter()
        .filter_map(|(id, _)| b64url_decode(id).ok())
        .collect::<Vec<_>>();
    let user_id = hex::decode(&user.webauthn_user_id).unwrap_or_default();
    if user_id.is_empty() {
        return Err(AppError::new(500, "Something went wrong"));
    }
    let builder = webauthn
        .new_challenge_register_builder(&user_id, &user.email, &user.name)
        .map_err(passkey_error)?
        .attestation(webauthn_rs_core::proto::AttestationConveyancePreference::None)
        .user_verification_policy(UserVerificationPolicy::Preferred)
        .require_resident_key(true)
        .exclude_credentials(Some(exclude));
    let (options, state) = webauthn
        .generate_challenge_register(builder)
        .map_err(passkey_error)?;
    let cookie = store_ceremony(db, origin, Some(&user.id), "register", &state).await?;
    let body = serde_json::to_value(&options.public_key).unwrap_or(json!({}));
    Ok((body, cookie))
}

pub async fn register_verify(
    db: &SqlitePool,
    webauthn: &WebauthnCore,
    user: &User,
    headers: &HeaderMap,
    origin: &str,
    body: serde_json::Value,
) -> Result<HeaderValue, AppError> {
    let ceremony = take_ceremony(db, headers, origin, "register").await?;
    if ceremony.user_id.as_deref() != Some(user.id.as_str()) {
        return Err(AppError::new(400, "This passkey registration expired"));
    }
    let state: RegistrationState = serde_json::from_str(&ceremony.state)
        .map_err(|_| AppError::new(400, "This passkey registration expired"))?;
    let parsed: PasskeyBody =
        serde_json::from_value(body).map_err(|_| AppError::new(400, "Invalid passkey response"))?;
    let reg: RegisterPublicKeyCredential = serde_json::from_value(parsed.response)
        .map_err(|_| AppError::new(400, "That passkey could not be registered, please try again"))?;
    let cred = webauthn
        .register_credential(&reg, &state, None)
        .map_err(|_| AppError::new(400, "That passkey could not be registered, please try again"))?;
    let transports = serde_json::to_string(&reg.response.transports.clone().unwrap_or_default())
        .unwrap_or_else(|_| "[]".into());
    let now = now_ms();
    let inserted = sqlx::query(
        "INSERT INTO passkeys (id, user_id, credential_id, public_key, counter, transports, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(format!("pk_{}", random_hex(10)))
    .bind(&user.id)
    .bind(b64url_encode(&cred.cred_id))
    .bind(store_cose(&cred.cred))
    .bind(cred.counter as i64)
    .bind(transports)
    .bind(now)
    .bind(now)
    .execute(db)
    .await;
    match inserted {
        Err(error) if is_unique(&error) => {
            return Err(AppError::new(400, "This passkey is already registered"));
        }
        Err(error) => return Err(error.into()),
        Ok(_) => {}
    }
    Ok(clear_challenge(origin))
}

pub async fn login_options(
    db: &SqlitePool,
    webauthn: &WebauthnCore,
    headers: &HeaderMap,
    origin: &str,
) -> Result<(serde_json::Value, HeaderValue), AppError> {
    let ip = client_ip(headers);
    if !rate_limit(db, &format!("pk-login:{ip}"), 30, 15 * 60 * 1000).await? {
        return Err(AppError::new(429, "Too many attempts, please try again later"));
    }
    let builder = webauthn
        .new_challenge_authenticate_builder(Vec::new(), Some(UserVerificationPolicy::Preferred))
        .map_err(passkey_error)?
        .allow_backup_eligible_upgrade(true);
    let (options, state) = webauthn
        .generate_challenge_authenticate(builder)
        .map_err(passkey_error)?;
    let cookie = store_ceremony(db, origin, None, "login", &state).await?;
    let body = serde_json::to_value(&options.public_key).unwrap_or(json!({}));
    Ok((body, cookie))
}

pub async fn login_verify(
    db: &SqlitePool,
    webauthn: &WebauthnCore,
    headers: &HeaderMap,
    origin: &str,
    body: serde_json::Value,
) -> Result<(HeaderValue, HeaderValue), AppError> {
    let parsed: PasskeyBody =
        serde_json::from_value(body).map_err(|_| AppError::new(400, "Invalid passkey response"))?;
    let pk: PublicKeyCredential = serde_json::from_value(parsed.response.clone())
        .map_err(|_| AppError::new(400, "Invalid passkey response"))?;
    if pk.id.is_empty() {
        return Err(AppError::new(400, "Invalid passkey response"));
    }
    let ceremony = take_ceremony(db, headers, origin, "login").await?;
    let mut state: AuthenticationState = serde_json::from_str(&ceremony.state)
        .map_err(|_| AppError::new(400, "This sign-in attempt expired, please try again"))?;
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query_as::<_, PasskeyRow>(
        "SELECT id, user_id, credential_id, public_key, counter, transports FROM passkeys WHERE credential_id = ?",
    )
    .bind(&pk.id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::new(401, "That passkey is not registered"))?;

    let result = verify_stored(webauthn, &mut state, &pk, &row).map_err(|_| {
        AppError::new(401, "That passkey could not be verified")
    })?;
    let now = now_ms();
    let updated = sqlx::query("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ? AND counter = ?")
        .bind(result.counter() as i64)
        .bind(now)
        .bind(&row.id)
        .bind(row.counter)
        .execute(&mut *tx)
        .await?;
    if updated.rows_affected() != 1 {
        return Err(AppError::new(401, "That passkey could not be verified"));
    }
    let session = create_session(&mut tx, origin, &row.user_id).await?;
    tx.commit().await?;
    Ok((session, clear_challenge(origin)))
}

pub async fn remove_passkey(db: &SqlitePool, user: &User, passkey_id: &str) -> Result<(), AppError> {
    let removed = sqlx::query("DELETE FROM passkeys WHERE id = ? AND user_id = ?")
        .bind(passkey_id)
        .bind(&user.id)
        .execute(db)
        .await?;
    if removed.rows_affected() != 1 {
        return Err(AppError::new(404, "Passkey not found"));
    }
    Ok(())
}

async fn create_session(
    tx: &mut Transaction<'_, Sqlite>,
    origin: &str,
    user_id: &str,
) -> Result<HeaderValue, AppError> {
    let token = random_token(32);
    let now = now_ms();
    sqlx::query("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
        .bind(sha256_hex(&token))
        .bind(user_id)
        .bind(now)
        .bind(now + SESSION_SECONDS * 1000)
        .execute(&mut **tx)
        .await?;
    Ok(make_cookie(origin, session_cookie_name(origin), &token, SESSION_SECONDS))
}

struct Ceremony {
    user_id: Option<String>,
    state: String,
}

async fn store_ceremony(
    db: &SqlitePool,
    origin: &str,
    user_id: Option<&str>,
    kind: &str,
    state: &impl serde::Serialize,
) -> Result<HeaderValue, AppError> {
    let token = random_token(32);
    let state = serde_json::to_string(state).map_err(|_| AppError::new(500, "Something went wrong"))?;
    sqlx::query(
        "INSERT INTO webauthn_challenges (challenge, user_id, kind, expires_at, state) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&token)
    .bind(user_id)
    .bind(kind)
    .bind(now_ms() + 5 * 60 * 1000)
    .bind(state)
    .execute(db)
    .await?;
    Ok(make_cookie(origin, challenge_cookie_name(origin), &token, 300))
}

async fn take_ceremony(
    db: &SqlitePool,
    headers: &HeaderMap,
    origin: &str,
    kind: &str,
) -> Result<Ceremony, AppError> {
    let Some(token) = cookie_value(headers, challenge_cookie_name(origin)) else {
        return Err(AppError::new(400, "This sign-in attempt expired, please try again"));
    };
    let row = sqlx::query_as::<_, (Option<String>, i64, String)>(
        "DELETE FROM webauthn_challenges WHERE challenge = ? AND kind = ?
         RETURNING user_id, expires_at, state",
    )
    .bind(&token)
    .bind(kind)
    .fetch_optional(db)
    .await?;
    let Some((user_id, expires_at, state)) = row else {
        return Err(AppError::new(400, "This sign-in attempt expired, please try again"));
    };
    if expires_at < now_ms() {
        return Err(AppError::new(400, "This sign-in attempt expired, please try again"));
    }
    Ok(Ceremony { user_id, state })
}

fn clear_challenge(origin: &str) -> HeaderValue {
    make_cookie(origin, challenge_cookie_name(origin), "", 0)
}

fn verify_stored(
    webauthn: &WebauthnCore,
    state: &mut AuthenticationState,
    pk: &PublicKeyCredential,
    row: &PasskeyRow,
) -> Result<webauthn_rs_core::proto::AuthenticationResult, WebauthnError> {
    // Old rows do not store backup flags. A synced passkey has them set; a
    // security key does not. Signature verification still has to pass.
    for (eligible, backed_up) in [(true, true), (false, false)] {
        let cred = match credential_from_row(row, eligible, backed_up) {
            Ok(cred) => cred,
            Err(_) => continue,
        };
        state.set_allowed_credentials(vec![cred]);
        match webauthn.authenticate_credential(pk, state) {
            Ok(result) => return Ok(result),
            Err(error) if backup_mismatch(&error) => continue,
            Err(error) => return Err(error),
        }
    }
    Err(WebauthnError::AuthenticationFailure)
}

fn backup_mismatch(error: &WebauthnError) -> bool {
    matches!(
        error,
        WebauthnError::CredentialBackupEligibilityInconsistent
            | WebauthnError::CredentialMayNotBeHardwareBound
    )
}

fn credential_from_row(row: &PasskeyRow, backup_eligible: bool, backup_state: bool) -> Result<Credential, AppError> {
    Ok(Credential {
        cred_id: b64url_decode(&row.credential_id)?,
        cred: load_cose(&row.public_key)?,
        counter: row.counter.max(0) as u32,
        transports: parse_transports(row.transports.as_deref()),
        user_verified: false,
        backup_eligible,
        backup_state,
        registration_policy: UserVerificationPolicy::Preferred,
        extensions: RegisteredExtensions::none(),
        attestation: ParsedAttestation::default(),
        attestation_format: AttestationFormat::None,
    })
}

fn parse_transports(value: Option<&str>) -> Option<Vec<AuthenticatorTransport>> {
    let value = value?;
    serde_json::from_str(value).ok()
}

fn passkey_error(error: WebauthnError) -> AppError {
    tracing::warn!(%error, "passkey ceremony failed");
    AppError::new(400, "That passkey could not be verified")
}

fn load_cose(stored: &str) -> Result<COSEKey, AppError> {
    let bytes = b64url_decode(stored)?;
    if let Ok(value) = serde_cbor_2::from_slice::<serde_cbor_2::Value>(&bytes) {
        if let Ok(key) = COSEKey::try_from(&value) {
            return Ok(key);
        }
    }
    serde_json::from_slice(&bytes).map_err(|_| AppError::new(401, "That passkey could not be verified"))
}

fn store_cose(key: &COSEKey) -> String {
    let bytes = encode_cose(key).unwrap_or_else(|_| serde_json::to_vec(key).unwrap_or_default());
    b64url_encode(&bytes)
}

fn encode_cose(key: &COSEKey) -> Result<Vec<u8>, ()> {
    let alg = key.type_ as i128;
    let pairs = match &key.key {
        COSEKeyType::EC_EC2(ec) => {
            let curve = match ec.curve {
                ECDSACurve::SECP256R1 => 1,
                ECDSACurve::SECP384R1 => 2,
                ECDSACurve::SECP521R1 => 3,
            };
            vec![
                (cbor_int(1), cbor_int(2)),
                (cbor_int(3), cbor_int(alg)),
                (cbor_int(-1), cbor_int(curve)),
                (cbor_int(-2), cbor_bstr(&ec.x)),
                (cbor_int(-3), cbor_bstr(&ec.y)),
            ]
        }
        COSEKeyType::RSA(rsa) => vec![
            (cbor_int(1), cbor_int(3)),
            (cbor_int(3), cbor_int(alg)),
            (cbor_int(-1), cbor_bstr(&rsa.n)),
            (cbor_int(-2), cbor_bstr(&rsa.e)),
        ],
        COSEKeyType::EC_OKP(okp) => {
            let curve = match okp.curve {
                EDDSACurve::ED25519 => 6,
                EDDSACurve::ED448 => 7,
            };
            vec![
                (cbor_int(1), cbor_int(1)),
                (cbor_int(3), cbor_int(alg)),
                (cbor_int(-1), cbor_int(curve)),
                (cbor_int(-2), cbor_bstr(&okp.x)),
            ]
        }
    };
    Ok(cbor_map(pairs))
}

fn cbor_uint(major: u8, n: u64) -> Vec<u8> {
    if n < 24 {
        vec![(major << 5) | n as u8]
    } else if n < 256 {
        vec![(major << 5) | 24, n as u8]
    } else if n < 65536 {
        let mut out = vec![(major << 5) | 25];
        out.extend_from_slice(&(n as u16).to_be_bytes());
        out
    } else if n < 1 << 32 {
        let mut out = vec![(major << 5) | 26];
        out.extend_from_slice(&(n as u32).to_be_bytes());
        out
    } else {
        let mut out = vec![(major << 5) | 27];
        out.extend_from_slice(&n.to_be_bytes());
        out
    }
}

fn cbor_int(n: i128) -> Vec<u8> {
    if n >= 0 {
        cbor_uint(0, n as u64)
    } else {
        cbor_uint(1, (-1 - n) as u64)
    }
}

fn cbor_bstr(bytes: &[u8]) -> Vec<u8> {
    let mut out = cbor_uint(2, bytes.len() as u64);
    out.extend_from_slice(bytes);
    out
}

fn cbor_map(pairs: Vec<(Vec<u8>, Vec<u8>)>) -> Vec<u8> {
    let mut out = cbor_uint(5, pairs.len() as u64);
    for (key, value) in pairs {
        out.extend(key);
        out.extend(value);
    }
    out
}

fn urlencoding(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[derive(sqlx::FromRow)]
struct UserRow {
    id: String,
    name: String,
    email: String,
    webauthn_user_id: String,
}

impl From<UserRow> for User {
    fn from(row: UserRow) -> Self {
        Self {
            id: row.id,
            name: row.name,
            email: row.email,
            webauthn_user_id: row.webauthn_user_id,
        }
    }
}

#[derive(sqlx::FromRow)]
struct PasskeyRow {
    id: String,
    user_id: String,
    credential_id: String,
    public_key: String,
    counter: i64,
    transports: Option<String>,
}

#[cfg(test)]
mod tests {
    use sqlx::sqlite::SqlitePoolOptions;

    use super::*;

    async fn test_db() -> SqlitePool {
        let db = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&db).await.unwrap();
        db
    }

    async fn insert_user(db: &SqlitePool, id: &str, email: &str) {
        sqlx::query(
            "INSERT INTO users (id, name, email, webauthn_user_id, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(id)
        .bind("Test User")
        .bind(email)
        .bind(format!("webauthn-{id}"))
        .bind(now_ms())
        .execute(db)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn magic_email_previews_without_consuming_and_verify_commits_once() {
        let db = test_db().await;
        insert_user(&db, "user", "ada@example.test").await;
        let token = "magic-token";
        let now = now_ms();
        sqlx::query(
            "INSERT INTO magic_tokens (id, user_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(sha256_hex(token))
        .bind("user")
        .bind("ada@example.test")
        .bind(now)
        .bind(now + 60_000)
        .execute(&db)
        .await
        .unwrap();

        assert_eq!(
            magic_email(&db, token).await.unwrap().as_deref(),
            Some("ada@example.test")
        );
        let used_at: Option<i64> = sqlx::query_scalar("SELECT used_at FROM magic_tokens WHERE id = ?")
            .bind(sha256_hex(token))
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(used_at, None);

        assert!(verify_magic(&db, token, "http://localhost:8080").await.unwrap().is_some());
        assert_eq!(magic_email(&db, token).await.unwrap(), None);
        assert!(verify_magic(&db, token, "http://localhost:8080").await.unwrap().is_none());
        let sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE user_id = 'user'")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(sessions, 1);
        let verified_at: Option<i64> =
            sqlx::query_scalar("SELECT email_verified_at FROM users WHERE id = 'user'")
                .fetch_one(&db)
                .await
                .unwrap();
        assert!(verified_at.is_some());
    }

    #[tokio::test]
    async fn ceremony_consumption_is_kind_scoped_and_single_use() {
        let db = test_db().await;
        sqlx::query(
            "INSERT INTO webauthn_challenges (challenge, user_id, kind, expires_at, state)
             VALUES ('challenge', NULL, 'login', ?, 'state')",
        )
        .bind(now_ms() + 60_000)
        .execute(&db)
        .await
        .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("cookie", HeaderValue::from_static("rc_pk=challenge"));
        let origin = "http://localhost:8080";

        assert!(take_ceremony(&db, &headers, origin, "register").await.is_err());
        let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM webauthn_challenges")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(remaining, 1);

        let ceremony = take_ceremony(&db, &headers, origin, "login").await.unwrap();
        assert_eq!(ceremony.state, "state");
        assert!(take_ceremony(&db, &headers, origin, "login").await.is_err());
        let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM webauthn_challenges")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(remaining, 0);
    }

    #[tokio::test]
    async fn global_mail_cap_response_does_not_depend_on_registration() {
        let db = test_db().await;
        insert_user(&db, "user", "known@example.test").await;
        let config = Config {
            database_url: String::new(),
            listen_addr: String::new(),
            app_origin: Some("http://localhost:8080".into()),
            rp_name: "Test".into(),
            mail_from: "Renshuchess <login@example.test>".into(),
            mail_daily_cap: 0,
            mailgun: None,
        };
        let outbox = Mutex::new(Vec::new());
        let headers = HeaderMap::new();
        let origin = "http://localhost:8080";

        let known = request_link(
            &db,
            &config,
            &outbox,
            &headers,
            "known@example.test",
            None,
            origin,
        )
        .await
        .unwrap_err();
        let unknown = request_link(
            &db,
            &config,
            &outbox,
            &headers,
            "unknown@example.test",
            None,
            origin,
        )
        .await
        .unwrap_err();
        assert_eq!(known.status, 429);
        assert_eq!(unknown.status, 429);
        assert_eq!(known.message, unknown.message);
        assert!(outbox.lock().unwrap().is_empty());
    }
}


