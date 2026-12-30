use std::io::Read;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, HeaderMap, Request, StatusCode};
use http_body_util::BodyExt;
use renshuchess::db;
use renshuchess::web::{self, AppState};
use renshuchess::Config;
use tower::ServiceExt;

struct TestApp {
    app: axum::Router,
    db: sqlx::SqlitePool,
    outbox: Arc<std::sync::Mutex<Vec<renshuchess::email::SentMail>>>,
    _dir: tempfile::TempDir,
}

async fn app() -> TestApp {
    app_with_origin(Some("http://localhost:8080")).await
}

async fn app_with_origin(origin: Option<&str>) -> TestApp {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.sqlite");
    let config = Config {
        database_url: format!("sqlite://{}?mode=rwc", path.display()),
        listen_addr: "127.0.0.1:0".into(),
        app_origin: origin.map(str::to_string),
        rp_name: "Renshuchess Test".into(),
        mail_from: "Renshuchess <login@example.test>".into(),
        mail_daily_cap: 100,
        mailgun: None,
    };
    let pool = db::connect(&config.database_url, 5).await.unwrap();
    db::migrate(&pool).await.unwrap();
    let state = AppState::new(pool.clone(), config).unwrap();
    let outbox = state.outbox.clone();
    TestApp { app: web::router(state), db: pool, outbox, _dir: dir }
}

fn encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            b' ' => out.push('+'),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

fn form(path: &str, cookie: &str, body: &str) -> Request<Body> {
    let mut builder = Request::builder()
        .method("POST")
        .uri(format!("http://localhost:8080{path}"))
        .header(header::HOST, "localhost:8080")
        .header(header::ORIGIN, "http://localhost:8080")
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
    if !cookie.is_empty() {
        builder = builder.header(header::COOKIE, cookie);
    }
    builder.body(Body::from(body.to_string())).unwrap()
}

fn request(method: &str, path: &str, cookie: Option<&str>, body: Option<&str>) -> Request<Body> {
    let mut builder = Request::builder()
        .method(method)
        .uri(format!("http://localhost:8080{path}"))
        .header(header::HOST, "localhost:8080")
        .header(header::ORIGIN, "http://localhost:8080");
    if let Some(cookie) = cookie {
        builder = builder.header(header::COOKIE, cookie);
    }
    if body.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    builder.body(Body::from(body.unwrap_or("").to_string())).unwrap()
}

async fn bytes(response: axum::response::Response) -> (StatusCode, HeaderMap, Vec<u8>) {
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.into_body().collect().await.unwrap().to_bytes().to_vec();
    (status, headers, body)
}

fn cookie(headers: &HeaderMap) -> String {
    headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find_map(|value| value.split(';').next())
        .unwrap_or("")
        .to_string()
}

fn location(headers: &HeaderMap) -> String {
    headers.get(header::LOCATION).unwrap().to_str().unwrap().to_string()
}

async fn magic_link(test: &TestApp, path: &str, body: &str) -> String {
    let (status, _, _) = bytes(test.app.clone().oneshot(form(path, "", body)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    test.outbox.lock().unwrap().last().unwrap().link.clone()
}

async fn sign_in(test: &TestApp, name: &str, email: &str) -> String {
    let body = format!("name={}&email={}&next=", encode(name), encode(email));
    let link = magic_link(test, "/signup", &body).await;
    assert!(link.contains("/api/auth/magic?token="));
    let (status, headers, body) = bytes(
        test.app
            .clone()
            .oneshot(Request::builder().uri(&link).header(header::HOST, "localhost:8080").body(Body::empty()).unwrap())
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.get(header::SET_COOKIE).is_none());
    assert!(String::from_utf8(body).unwrap().contains("Confirm sign-in"));

    let token = link.split("token=").nth(1).unwrap();
    let (status, headers, _) = bytes(
        test.app
            .clone()
            .oneshot(form("/auth/magic", "", &format!("token={}", encode(token))))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let session = cookie(&headers);
    assert!(session.contains("rc_session="));
    session
}

async fn user(test: &TestApp, session: &str) -> renshuchess::auth::User {
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, session.parse().unwrap());
    renshuchess::auth::current_user(&test.db, &headers, "http://localhost:8080")
        .await
        .unwrap()
        .unwrap()
}

async fn create_study(test: &TestApp, session: &str, title: &str, description: &str) -> String {
    let body = format!("title={}&description={}", encode(title), encode(description));
    let (status, headers, _) = bytes(test.app.clone().oneshot(form("/studies", session, &body)).await.unwrap()).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    location(&headers).trim_start_matches("/studies/").to_string()
}

async fn create_chapter(test: &TestApp, session: &str, study_id: &str, title: &str) -> String {
    let body = format!("title={}", encode(title));
    let (status, _, _) = bytes(
        test.app
            .clone()
            .oneshot(form(&format!("/studies/{study_id}/chapters"), session, &body))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", &format!("/studies/{study_id}"), Some(session), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let html = String::from_utf8(body).unwrap();
    let marker = "id=\"add-line-";
    let start = html.find(marker).expect("chapter dialog marker") + marker.len();
    let end = html[start..].find('"').unwrap();
    html[start..start + end].to_string()
}

async fn create_line_in(test: &TestApp, session: &str, chapter_id: &str, title: &str, side: &str) -> String {
    let body = format!("title={}&side={}&start_fen=&pgn=", encode(title), encode(side));
    let (status, headers, _) = bytes(
        test.app
            .clone()
            .oneshot(form(&format!("/chapters/{chapter_id}/lines"), session, &body))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    location(&headers).trim_start_matches("/editor/").to_string()
}

async fn create_line(test: &TestApp, session: &str, title: &str, side: &str) -> String {
    let study_id = create_study(test, session, title, "").await;
    let chapter_id = create_chapter(test, session, &study_id, "C").await;
    create_line_in(test, session, &chapter_id, title, side).await
}

#[tokio::test]
async fn signup_session_study_review_and_export() {
    let test = app().await;
    let session = sign_in(&test, "Ada Lovelace", "ada@example.test").await;

    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", "/home", Some(&session), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    assert!(String::from_utf8(body).unwrap().contains("Ada"));

    let study_id = create_study(&test, &session, "=2+2", "Export study").await;
    let chapter_id = create_chapter(&test, &session, &study_id, "Chapter/One").await;
    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", &format!("/studies/{study_id}"), Some(&session), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let study_html = String::from_utf8(body).unwrap();
    assert!(study_html.contains("data-pgn-file"));
    assert!(study_html.contains("/js/pgn-file.js"));
    let line_id = create_line_in(&test, &session, &chapter_id, "Line:One", "white").await;

    for (body, expected) in [
        ("action=play&square=e2", "sel=e2"),
        ("action=play&sel=e2&square=e4", ""),
        ("action=play&square=e7", "sel=e7"),
        ("action=play&sel=e7&square=e5", ""),
    ] {
        let (status, headers, _) = bytes(test.app.clone().oneshot(form(&format!("/editor/{line_id}"), &session, body)).await.unwrap()).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert!(location(&headers).contains(expected));
    }

    let (status, headers, _) = bytes(
        test.app
            .clone()
            .oneshot(form(&format!("/train/{line_id}?mode=learn"), &session, "action=review&rating=good&queue=0"))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let reviewed = location(&headers);
    assert!(reviewed.contains("done=1&rating=good"), "{reviewed}");
    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", &reviewed, Some(&session), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let html = String::from_utf8(body).unwrap();
    assert!(html.contains("Logged"));
    assert!(html.contains("Next review"));

    let (status, headers, body) = bytes(
        test.app.clone().oneshot(request("GET", "/api/account/export", Some(&session), None)).await.unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get(header::CONTENT_TYPE).unwrap(), "application/zip");
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(body)).unwrap();
    let mut names = Vec::new();
    for index in 0..archive.len() {
        names.push(archive.by_index(index).unwrap().name().unwrap().to_string());
    }
    assert!(names.iter().any(|name| name == "README.txt"));
    assert!(names.iter().any(|name| name.contains("Line-One.pgn")));
    let mut studies = String::new();
    archive.by_name("studies.csv").unwrap().read_to_string(&mut studies).unwrap();
    assert!(studies.contains("'=2+2"));
}

#[tokio::test]
async fn rejects_cross_origin_and_unknown_routes() {
    let test = app().await;
    let (status, headers, body) = bytes(
        test.app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("http://localhost:8080/api/auth/passkey/login/options")
                    .header(header::HOST, "localhost:8080")
                    .header(header::ORIGIN, "https://evil.example")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(headers.get("x-content-type-options").unwrap(), "nosniff");
    assert!(headers.get("content-security-policy").unwrap().to_str().unwrap().contains("default-src 'self'"));
    assert!(!headers.get("content-security-policy").unwrap().to_str().unwrap().contains("cloudflare"));
    assert_eq!(serde_json::from_slice::<serde_json::Value>(&body).unwrap()["error"], "Cross-origin request blocked");

    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", "/api/nope", None, None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(serde_json::from_slice::<serde_json::Value>(&body).unwrap()["error"], "Not found");

    for path in ["/api/config", "/api/me", "/api/home", "/api/studies"] {
        let (status, _, _) = bytes(test.app.clone().oneshot(request("GET", path, None, None)).await.unwrap()).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }

    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", "/privacy", None, None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let html = String::from_utf8(body).unwrap();
    assert!(html.contains("Privacy"));
    assert!(!html.to_lowercase().contains("turnstile"));
}

#[tokio::test]
async fn browser_assets_are_served() {
    let test = app().await;
    for path in [
        "/js/board.js",
        "/js/engine.js",
        "/js/pgn-file.js",
        "/js/passkey.js",
        "/js/sound.js",
        "/sounds/move.mp3",
        "/sounds/capture.mp3",
        "/sounds/check.mp3",
        "/stockfish/stockfish.js",
        "/stockfish/stockfish.wasm",
    ] {
        let (status, headers, body) = bytes(test.app.clone().oneshot(request("GET", path, None, None)).await.unwrap()).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert!(!body.is_empty(), "{path}");
        assert_eq!(headers.get(header::CACHE_CONTROL).unwrap(), "no-store", "{path}");
    }

    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", "/", None, None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let html = String::from_utf8(body).unwrap();
    let css_url = html
        .split("href=\"")
        .find_map(|part| part.split('"').next().filter(|url| url.starts_with("/css/app.css?v=")))
        .expect("fingerprinted stylesheet URL");
    assert_eq!(css_url.len(), "/css/app.css?v=".len() + 16);
    let (status, headers, _) = bytes(test.app.clone().oneshot(request("GET", css_url, None, None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get(header::CACHE_CONTROL).unwrap(), "no-store");
}

#[tokio::test]
async fn converts_engine_lines_to_san() {
    let test = app().await;
    let session = sign_in(&test, "San User", "san@example.test").await;
    let (status, _, body) = bytes(
        test.app
            .clone()
            .oneshot(request(
                "POST",
                "/api/engine/san",
                Some(&session),
                Some(r#"{"fen":"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1","lines":[["e2e4","e7e5","g1f3"]]}"#),
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["lines"][0], serde_json::json!(["e4", "e5", "Nf3"]));
}

#[tokio::test]
async fn illegal_move_is_not_saved() {
    let test = app().await;
    let session = sign_in(&test, "Move User", "moves@example.test").await;
    let line_id = create_line(&test, &session, "L", "white").await;

    let (status, headers, _) = bytes(test.app.clone().oneshot(form(&format!("/editor/{line_id}"), &session, "action=play&square=e2")).await.unwrap()).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(location(&headers).contains("sel=e2"));

    let (status, _, _) = bytes(test.app.clone().oneshot(form(&format!("/editor/{line_id}"), &session, "action=play&sel=e2&square=e5")).await.unwrap()).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", &format!("/editor/{line_id}"), Some(&session), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let html = String::from_utf8(body).unwrap();
    assert!(html.contains("No moves yet"));
    assert!(!html.contains("move-san"));
}

#[tokio::test]
async fn pages_play_and_train() {
    let test = app().await;
    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", "/", None, None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let html = String::from_utf8(body).unwrap();
    assert!(html.contains("/pieces/wP.svg"));
    assert!(!html.contains("<script"));

    let session = sign_in(&test, "Page User", "page@example.test").await;
    let line_id = create_line(&test, &session, "L", "white").await;

    let (status, headers, _) = bytes(test.app.clone().oneshot(form(&format!("/editor/{line_id}"), &session, "action=play&square=e2")).await.unwrap()).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(location(&headers).contains("sel=e2"));
    let (status, _, _) = bytes(test.app.clone().oneshot(form(&format!("/editor/{line_id}"), &session, "action=play&sel=e2&square=e4")).await.unwrap()).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", &format!("/editor/{line_id}"), Some(&session), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let html = String::from_utf8(body).unwrap();
    assert!(html.contains("move-san\">e4"));
    assert!(html.contains("/pieces/"));
    assert!(html.contains("/js/board.js"));
    assert!(html.contains("/js/sound.js?v="));
    assert!(!html.contains("on the server"));

    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", &format!("/editor/{line_id}?engine=1"), Some(&session), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let html = String::from_utf8(body).unwrap();
    assert!(html.contains("data-engine-panel"));
    assert!(html.contains("/js/engine.js"));
    assert!(html.contains("data-fen="));
    assert!(html.contains("data-eval-label"));

    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", &format!("/train/{line_id}?mode=learn"), Some(&session), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let html = String::from_utf8(body).unwrap();
    assert!(html.contains("Your move"));
    assert!(html.contains("/js/sound.js?v="));
    let (status, headers, _) = bytes(test.app.clone().oneshot(form(&format!("/train/{line_id}"), &session, "action=hint&mode=learn&ply=0")).await.unwrap()).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let next = location(&headers);
    let (status, _, body) = bytes(test.app.clone().oneshot(request("GET", &next, Some(&session), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    assert!(String::from_utf8(body).unwrap().contains("Ready to quiz"));
}

#[tokio::test]
async fn nonlocal_host_is_rejected_but_local_development_still_works() {
    let test = app_with_origin(None).await;
    let host_request = Request::builder()
        .method("POST")
        .uri("http://evil.example/signup")
        .header(header::HOST, "evil.example")
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(Body::from("name=Attacker&email=victim%40example.test&next="))
        .unwrap();
    let (status, _, _) = bytes(test.app.clone().oneshot(host_request).await.unwrap()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let users: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users").fetch_one(&test.db).await.unwrap();
    assert_eq!(users, 0);
    assert!(test.outbox.lock().unwrap().is_empty());

    let session = sign_in(&test, "Local User", "local@example.test").await;
    let (status, _, _) = bytes(test.app.clone().oneshot(request("GET", "/home", Some(&session), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn magic_links_require_same_origin_confirmation_and_are_single_use() {
    let test = app().await;
    let link = magic_link(&test, "/signup", "name=Magic+User&email=magic%40example.test&next=").await;
    let token = link.split("token=").nth(1).unwrap().to_string();

    for origin in [None, Some("https://evil.example")] {
        let mut builder = Request::builder()
            .method("POST")
            .uri("http://localhost:8080/auth/magic")
            .header(header::HOST, "localhost:8080")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
        if let Some(origin) = origin {
            builder = builder.header(header::ORIGIN, origin);
        }
        let request = builder.body(Body::from(format!("token={token}"))).unwrap();
        let (status, _, _) = bytes(test.app.clone().oneshot(request).await.unwrap()).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    let (status, headers, body) = bytes(
        test.app
            .clone()
            .oneshot(Request::builder().uri(&link).header(header::HOST, "localhost:8080").body(Body::empty()).unwrap())
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.get(header::SET_COOKIE).is_none());
    assert!(String::from_utf8(body).unwrap().contains("magic@example.test"));

    let body = format!("token={}", encode(&token));
    let (status, headers, _) = bytes(test.app.clone().oneshot(form("/auth/magic", "", &body)).await.unwrap()).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(cookie(&headers).contains("rc_session="));

    let (status, headers, _) = bytes(test.app.clone().oneshot(form("/auth/magic", "", &body)).await.unwrap()).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(location(&headers).contains("error=link"));
    assert!(!cookie(&headers).contains("rc_session="));
}

#[tokio::test]
async fn invalid_truncate_preserves_moves_and_valid_truncate_still_works() {
    let test = app().await;
    let session = sign_in(&test, "Truncate User", "truncate@example.test").await;
    let line_id = create_line(&test, &session, "Truncate line", "white").await;
    for body in ["action=play&sel=e2&square=e4", "action=play&sel=e7&square=e5"] {
        let (status, _, _) = bytes(
            test.app.clone().oneshot(form(&format!("/editor/{line_id}"), &session, body)).await.unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::SEE_OTHER);
    }

    for case in ["action=truncate", "action=truncate&ply=nope", "action=truncate&ply=-1"] {
        let (status, _, _) = bytes(
            test.app.clone().oneshot(form(&format!("/editor/{line_id}"), &session, case)).await.unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        let (status, _, body) = bytes(
            test.app.clone().oneshot(request("GET", &format!("/editor/{line_id}"), Some(&session), None)).await.unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let html = String::from_utf8(body).unwrap();
        assert_eq!(html.matches("class=\"move-san\"").count(), 2, "{case}");
        assert!(html.contains("move-san\">e4"));
        assert!(html.contains("move-san\">e5"));
    }

    let (status, _, _) = bytes(
        test.app
            .clone()
            .oneshot(form(&format!("/editor/{line_id}"), &session, "action=truncate&ply=1"))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let (_, _, body) = bytes(test.app.clone().oneshot(request("GET", &format!("/editor/{line_id}"), Some(&session), None)).await.unwrap()).await;
    let html = String::from_utf8(body).unwrap();
    assert_eq!(html.matches("class=\"move-san\"").count(), 1);
    assert!(html.contains("move-san\">e4"));
    assert!(!html.contains("move-san\">e5"));
}

#[tokio::test]
async fn stale_line_versions_cannot_overwrite_newer_moves() {
    let test = app().await;
    let session = sign_in(&test, "Version User", "version@example.test").await;
    let user = user(&test, &session).await;
    let line_id = create_line(&test, &session, "Version line", "white").await;
    let payload = renshuchess::studies::get_line(&test.db, &user, &line_id).await.unwrap();
    let stale_version = payload.line.updated_at;
    let first = renshuchess::moves::MoveIn { uci: "e2e4".into(), comment: None };
    let updated = renshuchess::studies::update_line(
        &test.db,
        &user,
        &line_id,
        stale_version,
        None,
        None,
        None,
        Some(vec![first.clone()]),
    )
    .await
    .unwrap();
    assert!(updated.line.updated_at > stale_version);

    let stale = renshuchess::studies::update_line(
        &test.db,
        &user,
        &line_id,
        stale_version,
        None,
        None,
        None,
        Some(vec![
            first,
            renshuchess::moves::MoveIn { uci: "e7e5".into(), comment: None },
        ]),
    )
    .await
    .unwrap_err();
    assert_eq!(stale.status, 409);
    let current = renshuchess::studies::get_line(&test.db, &user, &line_id).await.unwrap();
    assert_eq!(current.line.moves.len(), 1);
    assert_eq!(current.line.moves[0].uci, "e2e4");
}

#[tokio::test]
async fn corrupt_move_data_is_never_replaced_with_an_empty_line() {
    let test = app().await;
    let session = sign_in(&test, "Corrupt User", "corrupt@example.test").await;
    let user = user(&test, &session).await;
    let line_id = create_line(&test, &session, "Corrupt line", "white").await;
    let version: i64 = sqlx::query_scalar("SELECT updated_at FROM lines WHERE id = ?")
        .bind(&line_id)
        .fetch_one(&test.db)
        .await
        .unwrap();
    sqlx::query("UPDATE lines SET moves = 'not-json' WHERE id = ?")
        .bind(&line_id)
        .execute(&test.db)
        .await
        .unwrap();
    let error = renshuchess::studies::update_line(
        &test.db,
        &user,
        &line_id,
        version,
        Some("Changed title"),
        None,
        None,
        None,
    )
    .await
    .unwrap_err();
    assert_eq!(error.status, 500);
    let moves: String = sqlx::query_scalar("SELECT moves FROM lines WHERE id = ?")
        .bind(&line_id)
        .fetch_one(&test.db)
        .await
        .unwrap();
    assert_eq!(moves, "not-json");
}

#[tokio::test]
async fn cross_user_reads_mutations_and_redirects_stay_isolated() {
    let test = app().await;
    let alice = sign_in(&test, "Alice", "alice@example.test").await;
    let alice_user = user(&test, &alice).await;
    let study_id = create_study(&test, &alice, "Alice study", "").await;
    let chapter_id = create_chapter(&test, &alice, &study_id, "Alice chapter").await;
    let line_id = create_line_in(&test, &alice, &chapter_id, "Alice line", "white").await;
    let (status, _, _) = bytes(
        test.app
            .clone()
            .oneshot(form(&format!("/editor/{line_id}"), &alice, "action=play&sel=e2&square=e4"))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    sqlx::query(
        "INSERT INTO passkeys (id, user_id, credential_id, public_key, counter, created_at) VALUES ('pk_alice', ?, 'credential-alice', 'public', 0, 0)",
    )
    .bind(&alice_user.id)
    .execute(&test.db)
    .await
    .unwrap();

    let bob = sign_in(&test, "Bob", "bob@example.test").await;
    let (status, headers, _) = bytes(test.app.clone().oneshot(request("GET", &format!("/editor/{line_id}"), Some(&bob), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(location(&headers), "/studies");
    let (status, headers, _) = bytes(test.app.clone().oneshot(request("GET", &format!("/train/{line_id}"), Some(&bob), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(location(&headers), "/home");

    for (path, body) in [
        (format!("/chapters/{chapter_id}"), "title=Stolen".to_string()),
        (format!("/chapters/{chapter_id}/delete"), String::new()),
        (format!("/editor/{line_id}/delete"), String::new()),
        (format!("/editor/{line_id}"), "action=truncate&ply=0".to_string()),
        (format!("/settings/passkeys/pk_alice/delete"), String::new()),
    ] {
        let (status, headers, _) = bytes(test.app.clone().oneshot(form(&path, &bob, &body)).await.unwrap()).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{path}");
        assert!(!location(&headers).contains(&study_id), "{path} leaked {}", location(&headers));
    }

    let chapter_title: String = sqlx::query_scalar("SELECT title FROM chapters WHERE id = ?")
        .bind(&chapter_id)
        .fetch_one(&test.db)
        .await
        .unwrap();
    assert_eq!(chapter_title, "Alice chapter");
    let line_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM lines WHERE id = ?")
        .bind(&line_id)
        .fetch_one(&test.db)
        .await
        .unwrap();
    assert_eq!(line_count, 1);
    let passkey_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM passkeys WHERE id = 'pk_alice'")
        .fetch_one(&test.db)
        .await
        .unwrap();
    assert_eq!(passkey_count, 1);
    let moves: String = sqlx::query_scalar("SELECT moves FROM lines WHERE id = ?")
        .bind(&line_id)
        .fetch_one(&test.db)
        .await
        .unwrap();
    assert!(moves.contains("e2e4"));
}

#[tokio::test]
async fn account_deletion_cascades_all_personal_rows() {
    let test = app().await;
    let session = sign_in(&test, "Delete User", "delete@example.test").await;
    let user = user(&test, &session).await;
    let line_id = create_line(&test, &session, "Delete line", "white").await;
    let card_id: String = sqlx::query_scalar("SELECT id FROM cards WHERE line_id = ?")
        .bind(&line_id)
        .fetch_one(&test.db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO reviews (user_id, card_id, rating, reviewed_at) VALUES (?, ?, 3, 1)")
        .bind(&user.id)
        .bind(&card_id)
        .execute(&test.db)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO passkeys (id, user_id, credential_id, public_key, counter, created_at) VALUES ('pk_delete', ?, 'credential-delete', 'public', 0, 0)",
    )
    .bind(&user.id)
    .execute(&test.db)
    .await
    .unwrap();

    let (status, headers, _) = bytes(
        test.app
            .clone()
            .oneshot(form("/settings/delete", &session, "email=delete%40example.test"))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(location(&headers).contains("deleted=1"));
    for table in ["users", "sessions", "magic_tokens", "passkeys", "webauthn_challenges", "studies", "chapters", "lines", "cards", "reviews"] {
        let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new("SELECT COUNT(*) FROM ");
        query.push(table);
        let count = query.build_query_scalar::<i64>().fetch_one(&test.db).await.unwrap();
        assert_eq!(count, 0, "{table}");
    }
    let (status, _, _) = bytes(test.app.clone().oneshot(request("GET", "/home", Some(&session), None)).await.unwrap()).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
}

#[tokio::test]
async fn cleanup_deletes_only_expired_or_unverified_rows() {
    let test = app().await;
    let session = sign_in(&test, "Cleanup User", "cleanup@example.test").await;
    let user = user(&test, &session).await;
    sqlx::query("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ('expired-session', ?, 0, 0)")
        .bind(&user.id)
        .execute(&test.db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO magic_tokens (id, user_id, email, created_at, expires_at, used_at) VALUES ('used-token', ?, ?, 0, 9999999999999, 1)")
        .bind(&user.id)
        .bind(&user.email)
        .execute(&test.db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO webauthn_challenges (challenge, kind, expires_at, state) VALUES ('expired-challenge', 'login', 0, '{}')")
        .execute(&test.db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO rate_limits (key, window_start, count) VALUES ('old-rate', 0, 1), ('current-rate', 9999999999999, 1)")
        .execute(&test.db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO users (id, name, email, webauthn_user_id, created_at) VALUES ('old-unverified', 'Old', 'old@example.test', 'old-webauthn', 0)")
        .execute(&test.db)
        .await
        .unwrap();

    renshuchess::cleanup::run(&test.db).await.unwrap();
    for (table, column, value) in [
        ("sessions", "id", "expired-session"),
        ("magic_tokens", "id", "used-token"),
        ("webauthn_challenges", "challenge", "expired-challenge"),
        ("rate_limits", "key", "old-rate"),
        ("users", "id", "old-unverified"),
    ] {
        let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new("SELECT COUNT(*) FROM ");
        query.push(table).push(" WHERE ").push(column).push(" = ").push_bind(value);
        let count = query.build_query_scalar::<i64>().fetch_one(&test.db).await.unwrap();
        assert_eq!(count, 0, "{table}.{column}");
    }
    let current_rate: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM rate_limits WHERE key = 'current-rate'")
        .fetch_one(&test.db)
        .await
        .unwrap();
    assert_eq!(current_rate, 1);
    let sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE user_id = ?")
        .bind(&user.id)
        .fetch_one(&test.db)
        .await
        .unwrap();
    assert_eq!(sessions, 1);
}
