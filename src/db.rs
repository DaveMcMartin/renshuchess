use std::str::FromStr;
use std::time::Duration;

use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{SqliteConnection, SqlitePool};

use crate::error::AppError;

pub async fn connect(database_url: &str, max_connections: u32) -> Result<SqlitePool, AppError> {
    let options = SqliteConnectOptions::from_str(database_url)
        .map_err(|error| {
            tracing::error!(%error, "invalid database url");
            AppError::new(500, "Something went wrong")
        })?
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5));
    SqlitePoolOptions::new()
        .max_connections(max_connections)
        .acquire_timeout(Duration::from_secs(8))
        .connect_with(options)
        .await
        .map_err(AppError::from)
}

pub async fn migrate(pool: &SqlitePool) -> Result<(), AppError> {
    let migrator = sqlx::migrate!("./migrations");
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    // Recheck the schema after taking the write lock. A D1 export may already
    // have some or all of the schema and migration history.
    if table_exists(&mut *tx, "users").await? {
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS _sqlx_migrations (
                version BIGINT PRIMARY KEY,
                description TEXT NOT NULL,
                installed_on TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                success BOOLEAN NOT NULL,
                checksum BLOB NOT NULL,
                execution_time BIGINT NOT NULL
            )",
        )
        .execute(&mut *tx)
        .await?;
        let challenge_state = column_exists(&mut *tx, "webauthn_challenges", "state").await?;
        for migration in migrator.migrations.iter().filter(|migration| {
            migration.version == 1 || (migration.version == 2 && challenge_state)
        }) {
            sqlx::query(
                "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
                 VALUES (?, ?, 1, ?, 0)
                 ON CONFLICT(version) DO NOTHING",
            )
            .bind(migration.version)
            .bind(migration.description.as_ref())
            .bind(migration.checksum.as_ref())
            .execute(&mut *tx)
            .await?;
        }
    }
    tx.commit().await?;
    migrator.run(pool).await.map_err(|error| {
        tracing::error!(%error, "migration failed");
        AppError::new(500, "Something went wrong")
    })
}

async fn table_exists(conn: &mut SqliteConnection, name: &str) -> Result<bool, AppError> {
    let found: Option<i64> = sqlx::query_scalar(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .bind(name)
    .fetch_optional(conn)
    .await?;
    Ok(found.is_some())
}

async fn column_exists(
    conn: &mut SqliteConnection,
    table: &str,
    column: &str,
) -> Result<bool, AppError> {
    let found: Option<i64> = sqlx::query_scalar(
        "SELECT 1 FROM pragma_table_info(?) WHERE name = ? LIMIT 1",
    )
    .bind(table)
    .bind(column)
    .fetch_optional(conn)
    .await?;
    Ok(found.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn test_pool() -> SqlitePool {
        SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap()
    }

    async fn legacy_pool(with_state: bool) -> SqlitePool {
        let pool = test_pool().await;
        sqlx::raw_sql(include_str!("../migrations/0001_init.sql"))
            .execute(&pool)
            .await
            .unwrap();
        if with_state {
            sqlx::raw_sql(include_str!("../migrations/0002_challenge_state.sql"))
                .execute(&pool)
                .await
                .unwrap();
        }
        pool
    }

    async fn assert_history(pool: &SqlitePool) {
        let versions = sqlx::query_scalar::<_, i64>(
            "SELECT version FROM _sqlx_migrations ORDER BY version",
        )
        .fetch_all(pool)
        .await
        .unwrap();
        assert_eq!(versions, [1, 2]);
    }

    async fn state_exists(pool: &SqlitePool) -> bool {
        let mut conn = pool.acquire().await.unwrap();
        column_exists(&mut *conn, "webauthn_challenges", "state")
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn fresh_database_still_runs_all_migrations() {
        let pool = test_pool().await;
        migrate(&pool).await.unwrap();
        migrate(&pool).await.unwrap();
        assert_history(&pool).await;
        assert!(state_exists(&pool).await);
    }

    #[tokio::test]
    async fn legacy_schema_without_state_still_receives_second_migration() {
        let pool = legacy_pool(false).await;
        migrate(&pool).await.unwrap();
        assert_history(&pool).await;
        assert!(state_exists(&pool).await);
    }

    #[tokio::test]
    async fn legacy_baseline_is_atomic_and_repairs_history() {
        let pool = legacy_pool(true).await;
        migrate(&pool).await.unwrap();
        assert_history(&pool).await;

        sqlx::query("DELETE FROM _sqlx_migrations")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "CREATE TRIGGER fail_baseline BEFORE INSERT ON _sqlx_migrations
             WHEN NEW.version = 2 BEGIN SELECT RAISE(ABORT, 'simulated crash'); END",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert!(migrate(&pool).await.is_err());
        let versions = sqlx::query_scalar::<_, i64>("SELECT version FROM _sqlx_migrations")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert!(versions.is_empty());

        sqlx::query("DROP TRIGGER fail_baseline")
            .execute(&pool)
            .await
            .unwrap();
        migrate(&pool).await.unwrap();
        assert_history(&pool).await;

        for version in [1, 2] {
            sqlx::query("DELETE FROM _sqlx_migrations WHERE version = ?")
                .bind(version)
                .execute(&pool)
                .await
                .unwrap();
            migrate(&pool).await.unwrap();
            assert_history(&pool).await;
        }
        migrate(&pool).await.unwrap();
        assert_history(&pool).await;
    }
}
