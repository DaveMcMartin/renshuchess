use std::sync::Mutex;
use std::time::Duration;

use crate::config::{Config, MailgunConfig};
use crate::error::AppError;

#[derive(Clone, Debug)]
pub struct SentMail {
    pub to: String,
    pub link: String,
}

pub async fn send_magic_link(
    config: &Config,
    outbox: &Mutex<Vec<SentMail>>,
    to: &str,
    link: &str,
) -> Result<(), AppError> {
    let subject = "Your Renshuchess sign-in link";
    let text = format!(
        "Sign in to Renshuchess:\n\n{link}\n\nThis link expires in 15 minutes and can only be used once.\nIf you did not request it, you can ignore this email."
    );
    let html = format!(
        r#"<!doctype html>
<html><body style="margin:0;padding:32px 16px;background:#f4efe4;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#1e1b16">
  <div style="max-width:480px;margin:0 auto;background:#fffdf8;border:1px solid #ddd2bd;border-radius:16px;padding:32px">
    <div style="font-size:13px;letter-spacing:.14em;text-transform:uppercase;color:#2f5d46;font-weight:600">Renshuchess</div>
    <h1 style="font-family:Georgia,serif;font-size:26px;line-height:1.2;margin:14px 0 10px">Your sign-in link</h1>
    <p style="font-size:15px;line-height:1.6;color:#4c463b;margin:0 0 22px">Tap the button below to sign in. The link works once and expires in 15 minutes.</p>
    <a href="{escaped}" style="display:inline-block;background:#2f5d46;color:#fdfaf2;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:10px">Sign in to Renshuchess</a>
    <p style="font-size:13px;line-height:1.5;color:#7a7264;margin:24px 0 0">If you did not request this email, ignore it. Nobody can sign in without this link.</p>
  </div>
</body></html>"#,
        escaped = html_escape(link)
    );

    let Some(mailgun) = &config.mailgun else {
        tracing::info!(%to, %link, "dev magic link");
        outbox.lock().expect("outbox").push(SentMail {
            to: to.to_string(),
            link: link.to_string(),
        });
        return Ok(());
    };

    send_mailgun(mailgun, &config.mail_from, to, subject, &text, &html)
        .await
        .map_err(|error| {
            tracing::error!(%error, "email send failed");
            AppError::new(502, "Could not send the sign-in email. Please try again.")
        })?;
    Ok(())
}

async fn send_mailgun(
    mailgun: &MailgunConfig,
    from: &str,
    to: &str,
    subject: &str,
    text: &str,
    html: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let body = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("from", from)
        .append_pair("to", to)
        .append_pair("subject", subject)
        .append_pair("text", text)
        .append_pair("html", html)
        .finish();
    let url = format!(
        "{}/{}/messages",
        mailgun.api_base.trim_end_matches('/'),
        mailgun.domain.trim_matches('/')
    );
    let response = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?
        .post(url)
        .basic_auth("api", Some(&mailgun.api_key))
        .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!(
            "Mailgun API returned {status}: {}",
            body.chars().take(300).collect::<String>()
        )
        .into());
    }
    Ok(())
}

fn html_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;

    #[tokio::test]
    async fn mailgun_failures_are_not_reported_as_sent() {
        let config = Config {
            database_url: "sqlite::memory:".into(),
            listen_addr: "127.0.0.1:0".into(),
            app_origin: None,
            rp_name: "Renshuchess".into(),
            mail_from: "Renshuchess <login@example.test>".into(),
            mail_daily_cap: 10,
            mailgun: Some(MailgunConfig {
                api_key: "key".into(),
                domain: "mg.example.test".into(),
                api_base: "http://127.0.0.1:1".into(),
            }),
        };
        let outbox = Mutex::new(Vec::new());
        let error = send_magic_link(&config, &outbox, "user@example.test", "http://localhost:8080/api/auth/magic?token=test")
            .await
            .unwrap_err();
        assert_eq!(error.status, 502);
        assert!(outbox.lock().unwrap().is_empty());
    }
}
