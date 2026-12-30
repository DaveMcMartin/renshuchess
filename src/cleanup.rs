use sqlx::SqlitePool;

use crate::error::AppError;
use crate::util::now_ms;

pub async fn run(db: &SqlitePool) -> Result<(), AppError> {
    let now = now_ms();
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("DELETE FROM sessions WHERE expires_at <= ?")
        .bind(now)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM magic_tokens WHERE expires_at <= ? OR used_at IS NOT NULL")
        .bind(now)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM webauthn_challenges WHERE expires_at <= ?")
        .bind(now)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM rate_limits WHERE window_start <= ?")
        .bind(now - 24 * 60 * 60 * 1000)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM users WHERE email_verified_at IS NULL AND created_at <= ?")
        .bind(now - 7 * 24 * 60 * 60 * 1000)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
