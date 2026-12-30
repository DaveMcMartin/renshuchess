use renshuchess::db;
use renshuchess::web::{self, AppState};
use renshuchess::Config;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();
    let config = Config::from_env();
    config.validate()?;
    let listen = config.listen_addr.clone();
    let pool = db::connect(&config.database_url, 5).await?;
    db::migrate(&pool).await?;
    let state = AppState::new(pool, config)?;
    let app = web::router(state);
    let listener = tokio::net::TcpListener::bind(&listen).await?;
    tracing::info!(%listen, "listening");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}
