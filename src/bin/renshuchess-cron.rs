use renshuchess::cleanup;
use renshuchess::db;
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
    let pool = db::connect(&config.database_url, 1).await?;
    cleanup::run(&pool).await?;
    Ok(())
}
