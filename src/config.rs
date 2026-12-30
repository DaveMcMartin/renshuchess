use std::env;
use std::str::FromStr;

use sqlx::sqlite::SqliteConnectOptions;
use url::{Host, Url};

use crate::error::AppError;

#[derive(Clone, Debug)]
pub struct MailgunConfig {
    pub api_key: String,
    pub domain: String,
    pub api_base: String,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub database_url: String,
    pub listen_addr: String,
    pub app_origin: Option<String>,
    pub rp_name: String,
    pub mail_from: String,
    pub mail_daily_cap: i64,
    pub mailgun: Option<MailgunConfig>,
}

pub fn is_local_host(host: &str) -> bool {
    Url::parse(&format!("http://{host}")).ok().is_some_and(|url| is_local_url(&url))
}

pub fn is_local_origin(origin: &str) -> bool {
    Url::parse(origin).ok().is_some_and(|url| is_local_url(&url))
}

fn is_local_url(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

impl Config {
    pub fn from_env() -> Self {
        let database_url = env::var("DATABASE_URL").unwrap_or_else(|_| {
            let path = env::var("DATABASE_PATH").unwrap_or_else(|_| "renshuchess.sqlite".into());
            format!("sqlite://{path}?mode=rwc")
        });
        let mailgun_api_key = env::var("MAILGUN_API_KEY").unwrap_or_default();
        let mailgun_domain = env::var("MAILGUN_DOMAIN").unwrap_or_default();
        let mailgun = if mailgun_api_key.is_empty() && mailgun_domain.is_empty() {
            None
        } else {
            Some(MailgunConfig {
                api_key: mailgun_api_key,
                domain: mailgun_domain,
                api_base: env::var("MAILGUN_API_BASE")
                    .ok()
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| "https://api.mailgun.net/v3".into()),
            })
        };
        Self {
            database_url,
            listen_addr: env::var("LISTEN_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".into()),
            app_origin: env::var("APP_ORIGIN").ok().filter(|value| !value.is_empty()),
            rp_name: env::var("RP_NAME").unwrap_or_else(|_| "Renshuchess".into()),
            mail_from: env::var("MAIL_FROM")
                .unwrap_or_else(|_| "Renshuchess <login@mg.davidmartins.net>".into()),
            mail_daily_cap: env::var("MAIL_DAILY_CAP")
                .ok()
                .and_then(|value| value.parse().ok())
                .unwrap_or(200),
            mailgun,
        }
    }

    pub fn is_development(&self) -> bool {
        self.app_origin.as_deref().is_none_or(is_local_origin)
    }

    pub fn validate(&self) -> Result<(), AppError> {
        if let Some(origin) = &self.app_origin {
            let url = Url::parse(origin).map_err(|_| AppError::new(500, "APP_ORIGIN is invalid"))?;
            if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
                return Err(AppError::new(500, "APP_ORIGIN must be an HTTP(S) origin"));
            }
        }
        if self.is_development() {
            return Ok(());
        }
        let options = SqliteConnectOptions::from_str(&self.database_url)
            .map_err(|_| AppError::new(500, "DATABASE_URL is invalid"))?;
        if !options.get_filename().is_absolute() {
            return Err(AppError::new(500, "DATABASE_PATH must be an absolute path in production"));
        }
        let Some(mailgun) = &self.mailgun else {
            return Err(AppError::new(500, "MAILGUN_API_KEY and MAILGUN_DOMAIN are required in production"));
        };
        if mailgun.api_key.trim().is_empty() || mailgun.domain.trim().is_empty() {
            return Err(AppError::new(500, "MAILGUN_API_KEY and MAILGUN_DOMAIN are required in production"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(origin: Option<&str>, database_url: &str, mailgun: bool) -> Config {
        Config {
            database_url: database_url.into(),
            listen_addr: "127.0.0.1:8080".into(),
            app_origin: origin.map(str::to_string),
            rp_name: "Renshuchess".into(),
            mail_from: "Renshuchess <login@example.test>".into(),
            mail_daily_cap: 200,
            mailgun: mailgun.then(|| MailgunConfig {
                api_key: "key".into(),
                domain: "mg.example.test".into(),
                api_base: "https://api.mailgun.net/v3".into(),
            }),
        }
    }

    #[test]
    fn development_allows_relative_database_and_printed_links() {
        for origin in [None, Some("http://localhost:8080"), Some("http://[::1]:8080")] {
            let config = config(origin, "sqlite://renshuchess.sqlite?mode=rwc", false);
            assert!(config.is_development());
            config.validate().unwrap();
        }
    }

    #[test]
    fn production_requires_an_absolute_database_path() {
        let config = config(
            Some("https://renshuchess.example"),
            "sqlite://renshuchess.sqlite?mode=rwc",
            true,
        );
        assert!(!config.is_development());
        assert!(config.validate().unwrap_err().message.contains("absolute"));
    }

    #[test]
    fn production_requires_mailgun() {
        let config = config(
            Some("https://renshuchess.example"),
            "sqlite:///tmp/renshuchess.sqlite?mode=rwc",
            false,
        );
        assert!(config.validate().unwrap_err().message.contains("MAILGUN"));
    }

    #[test]
    fn production_accepts_absolute_database_and_mailgun() {
        let config = config(
            Some("https://renshuchess.example"),
            "sqlite:///tmp/renshuchess.sqlite?mode=rwc",
            true,
        );
        config.validate().unwrap();
    }

    #[test]
    fn local_host_detection_handles_ipv6_and_rejects_foreign_hosts() {
        assert!(is_local_host("localhost:8080"));
        assert!(is_local_host("127.0.0.1:8080"));
        assert!(is_local_host("[::1]:8080"));
        assert!(!is_local_host("evil.example"));
        assert!(!is_local_origin("https://evil.example"));
    }
}
