use std::sync::{Arc, Mutex};

use askama::Template;
use axum::body::Body;
use axum::extract::{Form, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rust_embed::RustEmbed;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use axum::extract::DefaultBodyLimit;
use tower_http::compression::CompressionLayer;

use chrono::Timelike;

use crate::account;
use crate::auth::{self, User};
use crate::board;
use crate::config::{is_local_host, Config};
use crate::email::SentMail;
use crate::error::AppError;
use crate::fsrs;
use crate::moves::{self, MoveIn, MoveRec};
use crate::studies::{self, ChapterDetail, HomeLine, StudyCard};
use crate::util::{self, now_ms, request_origin, safe_next};

#[derive(Clone)]
pub struct AppState {
    pub db: SqlitePool,
    pub config: Arc<Config>,
    pub webauthn: Arc<webauthn_rs_core::WebauthnCore>,
    pub outbox: Arc<Mutex<Vec<SentMail>>>,
}

impl AppState {
    pub fn new(db: SqlitePool, config: Config) -> Result<Self, AppError> {
        config.validate()?;
        Ok(Self {
            webauthn: Arc::new(auth::webauthn(&config)?),
            config: Arc::new(config),
            outbox: Arc::new(Mutex::new(Vec::new())),
            db,
        })
    }
}

#[derive(RustEmbed)]
#[folder = "public/"]
struct Assets;

mod filters {
    use super::Assets;
    use askama::{Result, Values};
    use sha2::{Digest, Sha256};

    #[askama::filter_fn]
    pub fn asset(path: &str, _: &dyn Values) -> Result<String> {
        let path = path.trim_start_matches('/');
        let data = Assets::get(path).map(|file| file.data.into_owned()).unwrap_or_default();
        let digest = Sha256::digest(&data);
        Ok(format!("/{path}?v={}", hex::encode(&digest[..8])))
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/", get(landing))
        .route("/privacy", get(|| async { static_html("privacy.html") }))
        .route("/terms", get(|| async { static_html("terms.html") }))
        .route("/login", get(login_page).post(login_post))
        .route("/signup", get(signup_page).post(signup_post))
        .route("/logout", post(logout))
        .route("/home", get(home_page))
        .route("/studies", get(studies_page).post(create_study))
        .route("/studies/{id}", get(study_page).post(update_study))
        .route("/studies/{id}/delete", post(delete_study))
        .route("/studies/{id}/chapters", post(create_chapter))
        .route("/chapters/{id}", post(rename_chapter))
        .route("/chapters/{id}/delete", post(delete_chapter))
        .route("/chapters/{id}/lines", post(create_line))
        .route("/editor/{id}", get(editor_page).post(editor_post))
        .route("/editor/{id}/delete", post(delete_line))
        .route("/train/{id}", get(train_page).post(train_post))
        .route("/settings", get(settings_page))
        .route("/settings/delete", post(delete_account))
        .route("/settings/passkeys/{id}/delete", post(delete_passkey))
        .route("/api/auth/magic", get(magic))
        .route("/auth/magic", post(magic_confirm))
        .route("/api/auth/passkey/register/options", post(api_register_options))
        .route("/api/auth/passkey/register/verify", post(api_register_verify))
        .route("/api/auth/passkey/login/options", post(api_login_options))
        .route("/api/auth/passkey/login/verify", post(api_login_verify))
        .route("/api/account/export", get(api_export))
        .route("/api/engine/san", post(api_engine_san))
        .route("/index.html", get(|| async { moved("/") }))
        .route("/privacy.html", get(|| async { moved("/privacy") }))
        .route("/terms.html", get(|| async { moved("/terms") }))
        .route("/login.html", get(|| async { moved("/login") }))
        .route("/signup.html", get(|| async { moved("/signup") }))
        .route("/home.html", get(|| async { moved("/home") }))
        .route("/studies.html", get(|| async { moved("/studies") }))
        .route("/settings.html", get(|| async { moved("/settings") }))
        .fallback(fallback)
        .method_not_allowed_fallback(method_not_allowed)
        .layer(DefaultBodyLimit::max(2_000_000))
        .layer(CompressionLayer::new())
        .layer(middleware::from_fn_with_state(state.clone(), secure))
        .with_state(state)
}

async fn secure(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    if state.config.app_origin.is_none() {
        let host = req.headers().get(header::HOST).and_then(|value| value.to_str().ok()).unwrap_or("");
        if !is_local_host(host) {
            let response = if path.starts_with("/api/") {
                json_error(StatusCode::BAD_REQUEST, "APP_ORIGIN is required for non-local requests")
            } else {
                (StatusCode::BAD_REQUEST, "APP_ORIGIN is required for non-local requests").into_response()
            };
            return secure_headers(response, &path);
        }
    }
    if method != Method::GET && method != Method::HEAD && method != Method::OPTIONS {
        if let Some(origin) = req.headers().get(header::ORIGIN).and_then(|value| value.to_str().ok()) {
            if origin != request_origin(req.headers(), &state.config) {
                let response = if path.starts_with("/api/") {
                    json_error(StatusCode::FORBIDDEN, "Cross-origin request blocked")
                } else {
                    (StatusCode::FORBIDDEN, "Cross-origin request blocked").into_response()
                };
                return secure_headers(response, &path);
            }
        }
        if path.starts_with("/api/") && matches!(method, Method::POST | Method::PUT | Method::PATCH) {
            let content_type = req.headers().get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or("");
            if !content_type.contains("application/json") {
                return secure_headers(json_error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Expected a JSON request"), &path);
            }
        }
    }
    let response = next.run(req).await;
    secure_headers(response, &path)
}

fn secure_headers(mut response: Response, path: &str) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("strict-origin-when-cross-origin"));
    headers.insert("permissions-policy", HeaderValue::from_static("camera=(), microphone=(), geolocation=(), payment=()"));
    headers.insert("cross-origin-opener-policy", HeaderValue::from_static("same-origin"));
    headers.insert("strict-transport-security", HeaderValue::from_static("max-age=31536000; includeSubDomains"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        ),
    );
    if private_path(path) {
        headers.insert("x-robots-tag", HeaderValue::from_static("noindex, nofollow"));
    }
    response
}

fn private_path(path: &str) -> bool {
    matches!(path, "/login" | "/signup" | "/home" | "/studies" | "/settings")
        || path.starts_with("/studies/")
        || path.starts_with("/editor/")
        || path.starts_with("/train/")
        || path.starts_with("/api/")
        || path.starts_with("/auth/magic")
        || path.starts_with("/chapters/")
}

async fn landing(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let origin = request_origin(&headers, &state.config);
    let signed_in = auth::current_user(&state.db, &headers, &origin).await.ok().flatten().is_some();
    render(LandingTemplate {
        signed_in,
        hero_board: board::decorative("r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 4 4", true),
        why_board: board::decorative("r2qkb1r/ppp2ppp/2npbn2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQK2R w KQkq - 0 6", false),
    })
}

async fn login_page(State(state): State<AppState>, headers: HeaderMap, Query(query): Query<AuthQuery>) -> Response {
    auth_page(&state, &headers, "login", &query, "", false, false).await
}

async fn signup_page(State(state): State<AppState>, headers: HeaderMap, Query(query): Query<AuthQuery>) -> Response {
    auth_page(&state, &headers, "signup", &query, "", false, false).await
}

async fn login_post(State(state): State<AppState>, headers: HeaderMap, Form(form): Form<AuthForm>) -> Response {
    auth_post(&state, &headers, "login", form).await
}

async fn signup_post(State(state): State<AppState>, headers: HeaderMap, Form(form): Form<AuthForm>) -> Response {
    auth_post(&state, &headers, "signup", form).await
}

async fn auth_page(
    state: &AppState,
    headers: &HeaderMap,
    mode: &str,
    query: &AuthQuery,
    email: &str,
    sent: bool,
    posted_error: bool,
) -> Response {
    let origin = request_origin(headers, &state.config);
    let next = safe_next((!query.next.is_empty()).then_some(query.next.as_str()));
    if !sent {
        if let Ok(Some(_)) = auth::current_user(&state.db, headers, &origin).await {
            return see(&next);
        }
    }
    let (error, error_ok) = if posted_error {
        (String::new(), false)
    } else if query.error == "link" {
        ("That sign-in link has expired or was already used. Request a new one below.".into(), false)
    } else if query.deleted == "1" {
        ("Your account and all of its data have been deleted. You can create a new account whenever you want.".into(), true)
    } else {
        (String::new(), false)
    };
    render(AuthTemplate {
        mode: mode.into(),
        error,
        error_ok,
        sent,
        email: email.into(),
        name: String::new(),
        next: next.clone(),
        next_query: encode_query(&next),
        board_html: auth_board(),
    })
}

async fn auth_post(state: &AppState, headers: &HeaderMap, mode: &str, form: AuthForm) -> Response {
    let origin = request_origin(headers, &state.config);
    let next = safe_next((!form.next.is_empty()).then_some(form.next.as_str()));
    let query = AuthQuery { next: next.clone(), error: String::new(), deleted: String::new() };
    let name = if mode == "signup" { Some(form.name.as_str()) } else { None };
    match auth::request_link(&state.db, &state.config, &state.outbox, headers, &form.email, name, &origin).await {
        Ok(()) => render(AuthTemplate {
            mode: mode.into(),
            error: String::new(),
            error_ok: false,
            sent: true,
            email: form.email.trim().to_string(),
            name: form.name,
            next: next.clone(),
            next_query: encode_query(&next),
            board_html: auth_board(),
        }),
        Err(error) => {
            let mut response = render(AuthTemplate {
                mode: mode.into(),
                error: error.message,
                error_ok: false,
                sent: false,
                email: form.email,
                name: form.name,
                next: next.clone(),
                next_query: encode_query(&next),
                board_html: auth_board(),
            });
            *response.status_mut() = StatusCode::from_u16(error.status).unwrap_or(StatusCode::BAD_REQUEST);
            let _ = query;
            response
        }
    }
}

async fn magic(State(state): State<AppState>, Query(query): Query<TokenQuery>) -> Response {
    match auth::magic_email(&state.db, &query.token).await {
        Ok(Some(email)) => {
            let mut response = render(MagicTemplate { token: query.token, email });
            response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response
        }
        Ok(None) | Err(_) => see("/login?error=link"),
    }
}

async fn magic_confirm(State(state): State<AppState>, headers: HeaderMap, Form(form): Form<TokenQuery>) -> Response {
    let origin = request_origin(&headers, &state.config);
    if headers.get(header::ORIGIN).and_then(|value| value.to_str().ok()) != Some(origin.as_str()) {
        return (StatusCode::FORBIDDEN, "Cross-origin request blocked").into_response();
    }
    match auth::verify_magic(&state.db, &form.token, &origin).await {
        Ok(Some(cookie)) => {
            let mut response = see("/home");
            response.headers_mut().insert(header::SET_COOKIE, cookie);
            response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response
        }
        Ok(None) | Err(_) => see("/login?error=link"),
    }
}

async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let origin = request_origin(&headers, &state.config);
    let cookie = auth::logout(&state.db, &headers, &origin).await.ok();
    let mut response = see("/");
    if let Some(cookie) = cookie {
        response.headers_mut().insert(header::SET_COOKIE, cookie);
    }
    response
}

async fn home_page(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(user) = page_user(&state, &headers, "/home").await else { return see_login("/home"); };
    let data = match studies::home(&state.db, &user).await {
        Ok(data) => data,
        Err(_) => return plain(StatusCode::INTERNAL_SERVER_ERROR, "Something went wrong"),
    };
    let passkeys: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM passkeys WHERE user_id = ?")
        .bind(&user.id)
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let first = user.name.split_whitespace().next().unwrap_or(&user.name);
    let due_count = data.counts.due;
    let learning = data.counts.learning;
    let study_count = data.counts.studies;
    let subtitle = if due_count > 0 {
        format!("{due_count} line{} ready for review.", if due_count == 1 { "" } else { "s" })
    } else if study_count == 0 {
        "Your queue is empty. Create a study to get started.".into()
    } else {
        "Nothing due right now. A good day to add a line.".into()
    };
    let hour = chrono::Utc::now().hour();
    let hello = if hour < 12 { "Good morning" } else if hour < 18 { "Good afternoon" } else { "Good evening" };
    render(HomeTemplate {
        title: "Train — Renshuchess".into(),
        user_name: user.name.clone(),
        active: "home".into(),
        flash: String::new(),
        flash_ok: false,
        date_label: chrono::Utc::now().format("%A, %B %d").to_string(),
        first_name: first.into(),
        greeting: format!("{hello}, {first}."),
        subtitle,
        due_count,
        learning_count: learning,
        study_count,
        first_due: data.due.first().map(|line| line.line_id.clone()).unwrap_or_default(),
        first_due_label: data.due.first().map(|line| line.due_label()).unwrap_or_default(),
        first_due_title: data.due.first().map(|line| line.title.clone()).unwrap_or_default(),
        due_more: due_count.saturating_sub(8),
        new_more: learning.saturating_sub(6),
        due: data.due.into_iter().take(8).collect(),
        fresh: data.new_lines.into_iter().take(6).collect(),
        has_passkey: passkeys > 0,
    })
}

async fn studies_page(State(state): State<AppState>, headers: HeaderMap, Query(query): Query<FlashQuery>) -> Response {
    let Some(user) = page_user(&state, &headers, "/studies").await else { return see_login("/studies"); };
    let studies = studies::list_studies(&state.db, &user).await.unwrap_or_default();
    render(StudiesTemplate {
        title: "Studies — Renshuchess".into(),
        user_name: user.name,
        active: "studies".into(),
        flash: query.flash,
        flash_ok: false,
        studies,
    })
}

async fn create_study(State(state): State<AppState>, headers: HeaderMap, Form(form): Form<StudyForm>) -> Response {
    let Some(user) = page_user(&state, &headers, "/studies").await else { return see_login("/studies"); };
    match studies::create_study(&state.db, &user, &form.title, &form.description).await {
        Ok(study) => see(&format!("/studies/{}", study.id)),
        Err(error) => see(&format!("/studies?flash={}", encode_query(&error.message))),
    }
}

async fn study_page(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>, Query(query): Query<FlashQuery>) -> Response {
    let Some(user) = page_user(&state, &headers, &format!("/studies/{id}")).await else {
        return see_login(&format!("/studies/{id}"));
    };
    if !valid_id(&id) {
        return see("/studies");
    }
    let detail = match studies::get_study(&state.db, &user, &id).await {
        Ok(detail) => detail,
        Err(_) => return see("/studies"),
    };
    render(StudyTemplate {
        title: format!("{} — Renshuchess", detail.study.title),
        user_name: user.name,
        active: "studies".into(),
        flash: query.flash,
        flash_ok: false,
        study_id: detail.study.id,
        study_title: detail.study.title,
        study_description: detail.study.description,
        chapters: detail.chapters,
    })
}

async fn update_study(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>, Form(form): Form<StudyForm>) -> Response {
    let Some(user) = page_user(&state, &headers, "/studies").await else { return see_login("/studies"); };
    match studies::update_study(&state.db, &user, &id, &form.title, &form.description).await {
        Ok(()) => see(&format!("/studies/{id}")),
        Err(error) => see(&format!("/studies/{id}?flash={}", encode_query(&error.message))),
    }
}

async fn delete_study(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    let Some(user) = page_user(&state, &headers, "/studies").await else { return see_login("/studies"); };
    let _ = studies::delete_study(&state.db, &user, &id).await;
    see("/studies")
}

async fn create_chapter(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>, Form(form): Form<TitleForm>) -> Response {
    let Some(user) = page_user(&state, &headers, "/studies").await else { return see_login("/studies"); };
    match studies::create_chapter(&state.db, &user, &id, &form.title).await {
        Ok(_) => see(&format!("/studies/{id}")),
        Err(error) => see(&format!("/studies/{id}?flash={}", encode_query(&error.message))),
    }
}

async fn rename_chapter(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>, Form(form): Form<TitleForm>) -> Response {
    let Some(user) = page_user(&state, &headers, "/studies").await else { return see_login("/studies"); };
    let study_id = study_for_chapter(&state.db, &user.id, &id).await;
    match studies::update_chapter(&state.db, &user, &id, &form.title).await {
        Ok(()) => see(&format!("/studies/{}", study_id.unwrap_or_default())),
        Err(error) => see(&format!("/studies/{}?flash={}", study_id.unwrap_or_default(), encode_query(&error.message))),
    }
}

async fn delete_chapter(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    let Some(user) = page_user(&state, &headers, "/studies").await else { return see_login("/studies"); };
    let study_id = study_for_chapter(&state.db, &user.id, &id).await.unwrap_or_default();
    let _ = studies::delete_chapter(&state.db, &user, &id).await;
    see(&format!("/studies/{study_id}"))
}

async fn create_line(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>, Form(form): Form<LineForm>) -> Response {
    let Some(user) = page_user(&state, &headers, "/studies").await else { return see_login("/studies"); };
    let study_id = study_for_chapter(&state.db, &user.id, &id).await.unwrap_or_default();
    let mut title = form.title.clone();
    let mut start_fen = form.start_fen.clone();
    let mut moves = Vec::new();
    if !form.pgn.trim().is_empty() {
        match moves::parse_pgn(&form.pgn, &form.start_fen) {
            Ok(imported) => {
                if title.trim().is_empty() {
                    title = if imported.opening.is_empty() { "Imported line".into() } else { imported.opening };
                }
                start_fen = imported.start_fen;
                moves = imported
                    .moves
                    .into_iter()
                    .map(|mov| MoveIn { uci: mov.uci, comment: Some(mov.comment) })
                    .collect();
            }
            Err(error) => return see(&format!("/studies/{study_id}?flash={}", encode_query(&error.message))),
        }
    }
    match studies::create_line(&state.db, &user, &id, &title, &form.side, Some(&start_fen), &moves).await {
        Ok(line) => see(&format!("/editor/{}", line.id)),
        Err(error) => see(&format!("/studies/{study_id}?flash={}", encode_query(&error.message))),
    }
}

async fn editor_page(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>, Query(query): Query<EditorQuery>) -> Response {
    let Some(user) = page_user(&state, &headers, &format!("/editor/{id}")).await else {
        return see_login(&format!("/editor/{id}"));
    };
    let payload = match studies::get_line(&state.db, &user, &id).await {
        Ok(payload) => payload,
        Err(_) => return see("/studies"),
    };
    let moves = &payload.line.moves;
    let selected = query.ply.parse::<usize>().ok().filter(|ply| *ply < moves.len()).or_else(|| moves.len().checked_sub(1));
    let flip = on(&query.flip);
    let engine_on = on(&query.engine);
    let pos = board::position(&payload.line.start_fen, moves, moves.len());
    let broken = pos.is_none();
    let pos = pos.unwrap_or_else(|| board::position(moves::START_FEN, &[], 0).expect("start"));
    let last = moves.last().and_then(|mov| uci_ends(&mov.uci));
    let engine_sans = if engine_on && !broken { board::legal_sans(&pos) } else { String::new() };
    let flash = if broken && query.flash.is_empty() { "This line has an invalid move.".into() } else { query.flash };
    let (note_san, note_comment, note_ply) = selected
        .map(|ply| (moves[ply].san.clone(), moves[ply].comment.clone(), ply.to_string()))
        .unwrap_or_default();
    render(EditorTemplate {
        title: format!("{} — Edit — Renshuchess", payload.line.title),
        user_name: user.name,
        active: "studies".into(),
        flash,
        flash_ok: false,
        study_id: payload.study.id,
        study_title: payload.study.title,
        chapter_title: payload.chapter.title,
        line_id: payload.line.id.clone(),
        line_title: payload.line.title,
        phase: payload.card.as_ref().map(|card| card.phase.clone()).unwrap_or_else(|| "learning".into()),
        side: payload.line.side.clone(),
        start_fen: payload.line.start_fen.clone(),
        move_count: moves.len(),
        save_state: if query.saved == "1" { "Details saved".into() } else { "Moves save as you play them.".into() },
        board_html: board::render(&pos, &board::BoardOpts {
            white_at_bottom: (payload.line.side != "black") ^ flip,
            interactive: !broken,
            selected: (!query.sel.is_empty()).then(|| query.sel.clone()),
            last_from: last.as_ref().map(|pair| pair.0.clone()),
            last_to: last.as_ref().map(|pair| pair.1.clone()),
            promo: !query.promo.is_empty(),
            ..board::BoardOpts::default()
        }),
        moves: moves.iter().enumerate().map(|(ply, mov)| EditorMove {
            ply,
            label: board::ply_label(&payload.line.start_fen, ply),
            san: mov.san.clone(),
            has_note: !mov.comment.trim().is_empty(),
            selected: selected == Some(ply),
        }).collect(),
        has_note: selected.is_some(),
        note_san,
        note_comment,
        note_ply,
        ply_value: query.ply,
        flip,
        engine: engine_on,
        flip_href: editor_url(&id, !flip, engine_on, &query.sel, "", &selected.map(|ply| ply.to_string()).unwrap_or_default(), ""),
        engine_href: editor_url(&id, flip, !engine_on, &query.sel, "", &selected.map(|ply| ply.to_string()).unwrap_or_default(), ""),
        engine_sans,
        sel: query.sel,
        promo: query.promo,
    })
}

async fn editor_post(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>, Form(form): Form<EditorForm>) -> Response {
    let next = format!("/editor/{id}");
    let Some(user) = page_user(&state, &headers, &next).await else { return see_login(&next); };
    let payload = match studies::get_line(&state.db, &user, &id).await {
        Ok(payload) => payload,
        Err(_) => return see("/studies"),
    };
    let flip = on(&form.flip);
    let engine = on(&form.engine);
    let back = |sel: &str, promo: &str, ply: &str, flash: &str| see(&editor_url(&id, flip, engine, sel, promo, ply, flash));
    match form.action.as_str() {
        "save" => match studies::update_line(&state.db, &user, &id, payload.line.updated_at, Some(&form.title), Some(&form.side), None, None).await {
            Ok(_) => {
                let mut url = editor_url(&id, flip, engine, "", "", &form.ply, "");
                url.push_str("&saved=1");
                see(&url)
            }
            Err(error) => back("", "", &form.ply, &error.message),
        },
        "fen" => match studies::update_line(&state.db, &user, &id, payload.line.updated_at, None, None, Some(&form.start_fen), Some(Vec::new())).await {
            Ok(_) => back("", "", "", ""),
            Err(error) => back("", "", &form.ply, &error.message),
        },
        "undo" => {
            let mut moves = payload.line.moves.clone();
            moves.pop();
            match save_moves(&state, &user, &id, payload.line.updated_at, moves).await {
                Ok(()) => back("", "", "", ""),
                Err(error) => back("", "", "", &error.message),
            }
        }
        "comment" => {
            let mut moves = payload.line.moves.clone();
            let Some(ply) = form.ply.parse::<usize>().ok().filter(|ply| *ply < moves.len()) else {
                return back("", "", "", "Choose a move first.");
            };
            moves[ply].comment = form.comment.clone();
            match save_moves(&state, &user, &id, payload.line.updated_at, moves).await {
                Ok(()) => back("", "", &form.ply, ""),
                Err(error) => back("", "", &form.ply, &error.message),
            }
        }
        "truncate" => {
            let mut moves = payload.line.moves.clone();
            let Some(ply) = form.ply.parse::<usize>().ok().filter(|ply| *ply < moves.len()) else {
                return back("", "", "", "Choose a move first.");
            };
            moves.truncate(ply);
            match save_moves(&state, &user, &id, payload.line.updated_at, moves).await {
                Ok(()) => back("", "", "", ""),
                Err(error) => back("", "", "", &error.message),
            }
        }
        "engine" => {
            let Some(pos) = board::position(&payload.line.start_fen, &payload.line.moves, payload.line.moves.len()) else {
                return back("", "", "", "This line has an invalid move.");
            };
            let Some(mov) = board::play_uci(&pos, &form.uci) else {
                return back("", "", &form.ply, "That engine move is not legal here.");
            };
            let mut moves = payload.line.moves.clone();
            moves.push(mov);
            match save_moves(&state, &user, &id, payload.line.updated_at, moves).await {
                Ok(()) => see(&editor_url(&id, flip, true, "", "", "", "")),
                Err(error) => back("", "", "", &error.message),
            }
        }
        _ => editor_play(&state, &user, &id, payload.line.updated_at, &payload.line.start_fen, &payload.line.moves, &form, flip, engine).await,
    }
}

async fn editor_play(state: &AppState, user: &User, id: &str, expected_updated_at: i64, start_fen: &str, line_moves: &[MoveRec], form: &EditorForm, flip: bool, engine: bool) -> Response {
    let back = |sel: &str, promo: &str, ply: &str, flash: &str| see(&editor_url(id, flip, engine, sel, promo, ply, flash));
    let Some(pos) = board::position(start_fen, line_moves, line_moves.len()) else {
        return back("", "", "", "This line has an invalid move.");
    };
    let dest = if !form.promotion.is_empty() && !form.to.is_empty() { form.to.as_str() } else { form.square.as_str() };
    match board::click(&pos, Some(&form.sel), dest, (!form.promotion.is_empty()).then_some(form.promotion.as_str())) {
        board::Click::Select(square) => back(&square, "", &form.ply, ""),
        board::Click::Promo { from, to } => back(&from, &to, &form.ply, ""),
        board::Click::Ignore => back(&form.sel, &form.promo, &form.ply, ""),
        board::Click::Played(mov) => {
            let mut moves = line_moves.to_vec();
            moves.push(mov);
            match save_moves(state, user, id, expected_updated_at, moves).await {
                Ok(()) => back("", "", "", ""),
                Err(error) => back("", "", "", &error.message),
            }
        }
    }
}

async fn delete_line(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    let Some(user) = page_user(&state, &headers, "/studies").await else { return see_login("/studies"); };
    let study_id: Option<String> = sqlx::query_scalar(
        "SELECT s.id FROM lines l JOIN chapters c ON c.id = l.chapter_id JOIN studies s ON s.id = c.study_id WHERE l.id = ? AND s.user_id = ?",
    )
    .bind(&id)
    .bind(&user.id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();
    let _ = studies::delete_line(&state.db, &user, &id).await;
    see(&format!("/studies/{}", study_id.unwrap_or_default()))
}

async fn train_page(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>, Query(query): Query<TrainQuery>) -> Response {
    let Some(user) = page_user(&state, &headers, &format!("/train/{id}")).await else {
        return see_login(&format!("/train/{id}"));
    };
    let payload = match studies::get_line(&state.db, &user, &id).await {
        Ok(payload) => payload,
        Err(_) => return see("/home"),
    };
    let learning = payload.card.as_ref().is_some_and(|card| card.phase == "learning");
    let mode = train_mode(&query.mode, learning);
    let queue = query.queue == "1";
    let misses = query.misses.parse::<i64>().unwrap_or(0).max(0);
    let moves = &payload.line.moves;
    let requested = query.ply.parse::<usize>().unwrap_or(0).min(moves.len());
    if query.done != "1" && query.sel.is_empty() && query.promo.is_empty() {
        let skipped = board::skip_to_user(&payload.line.start_fen, moves, requested, &payload.line.side);
        if skipped != requested {
            return see(&train_url(&id, mode, skipped, misses, queue, "", "", &query.wrong, &query.flash));
        }
    }
    let ply = requested;
    let pos = board::position(&payload.line.start_fen, moves, ply);
    let broken = pos.is_none();
    let pos = pos.unwrap_or_else(|| board::position(moves::START_FEN, &[], 0).expect("start"));
    let empty = moves.is_empty();
    let rated = query.done == "1";
    let finished = ply >= moves.len() || empty || broken;
    let your_turn = !rated && !finished && board::is_user(&pos, &payload.line.side);
    let learn = mode == "learn";
    let last = ply.checked_sub(1).and_then(|index| moves.get(index)).and_then(|mov| uci_ends(&mov.uci));
    let arrow = (learn && your_turn).then(|| uci_ends(&moves[ply].uci)).flatten();
    let user_moves = (0..moves.len()).filter(|&index| {
        board::position(&payload.line.start_fen, moves, index).is_some_and(|pos| board::is_user(&pos, &payload.line.side))
    }).count();
    let accuracy = if user_moves == 0 { 100 } else { ((user_moves as i64 - misses).max(0) * 100) / user_moves as i64 };
    let mut notes = Vec::new();
    for index in 0..ply.min(moves.len()) {
        let label = board::ply_label(&payload.line.start_fen, index);
        let number = label.trim_end_matches(['.', '…']).to_string();
        let yours = board::position(&payload.line.start_fen, moves, index).is_some_and(|pos| board::is_user(&pos, &payload.line.side));
        if notes.last().is_none_or(|row: &NoteRow| row.number != number) {
            notes.push(NoteRow { number, label, sans: Vec::new(), comments: Vec::new() });
        }
        let row = notes.last_mut().unwrap();
        row.sans.push(NoteSan { san: moves[index].san.clone(), yours });
        if !moves[index].comment.trim().is_empty() {
            row.comments.push(NoteComment { san: moves[index].san.clone(), text: moves[index].comment.clone() });
        }
    }
    let (status, status_kind) = if broken {
        ("This line has an invalid move.".into(), "wrong")
    } else if !query.flash.is_empty() {
        (query.flash.clone(), "wrong")
    } else if rated {
        ("Logged.".into(), "success")
    } else if empty {
        ("This line has no moves yet.".into(), "")
    } else if learn && finished {
        ("Line complete. Quiz time.".into(), "success")
    } else if finished {
        ("Quiz complete. How did that feel?".into(), "success")
    } else if learn {
        ("Your move. Follow the arrow.".into(), "your")
    } else {
        ("Your move.".into(), "your")
    };
    let next_line = if rated {
        studies::home(&state.db, &user).await.ok().and_then(|home| home.due.first().map(|line| line.line_id.clone())).unwrap_or_default()
    } else {
        String::new()
    };
    render(TrainTemplate {
        title: format!("{} — Renshuchess", payload.line.title),
        user_name: user.name,
        active: "home".into(),
        flash: String::new(),
        flash_ok: false,
        study_id: payload.study.id,
        study_title: payload.study.title,
        chapter_title: payload.chapter.title,
        line_id: payload.line.id,
        line_title: payload.line.title,
        side: payload.line.side.clone(),
        subtitle: format!("{} plies · you play {}{}", moves.len(), payload.line.side, if queue { " · queue mode" } else { "" }),
        mode: mode.into(),
        quiz: !learn,
        ply,
        progress: format!("{ply} / {} plies", moves.len()),
        misses,
        queue,
        status,
        status_kind: status_kind.into(),
        your_turn,
        hint: learn && your_turn,
        empty,
        learn_done: learn && finished && !empty && !broken && !rated,
        quiz_done: !learn && finished && !empty && !broken && !rated,
        rated,
        rating_label: rating_name(&query.rating).into(),
        due_label: query.due,
        next_line,
        accuracy,
        suggested: if misses == 0 { "good" } else if misses == 1 { "hard" } else { "again" }.into(),
        again_label: payload.previews.again.label,
        hard_label: payload.previews.hard.label,
        good_label: payload.previews.good.label,
        easy_label: payload.previews.easy.label,
        board_html: board::render(&pos, &board::BoardOpts {
            white_at_bottom: payload.line.side != "black",
            interactive: your_turn,
            selected: (!query.sel.is_empty()).then(|| query.sel.clone()),
            last_from: last.as_ref().map(|pair| pair.0.clone()),
            last_to: last.as_ref().map(|pair| pair.1.clone()),
            arrow_from: arrow.as_ref().map(|pair| pair.0.clone()),
            arrow_to: arrow.as_ref().map(|pair| pair.1.clone()),
            promo: !query.promo.is_empty(),
            wrong: (!query.wrong.is_empty()).then(|| query.wrong.clone()),
        }),
        notes,
        sel: query.sel,
        promo: query.promo,
    })
}

async fn train_post(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>, Form(form): Form<TrainForm>) -> Response {
    let next = format!("/train/{id}");
    let Some(user) = page_user(&state, &headers, &next).await else { return see_login(&next); };
    let payload = match studies::get_line(&state.db, &user, &id).await {
        Ok(payload) => payload,
        Err(_) => return see("/home"),
    };
    let learning = payload.card.as_ref().is_some_and(|card| card.phase == "learning");
    let mode = train_mode(&form.mode, learning);
    let queue = form.queue == "1";
    let misses = form.misses.parse::<i64>().unwrap_or(0).max(0);
    let ply = form.ply.parse::<usize>().unwrap_or(0).min(payload.line.moves.len());
    if form.action == "review" {
        return train_review(&state, &user, &id, &form.rating, queue).await;
    }
    let back = |ply, misses, sel: &str, promo: &str, wrong: &str, flash: &str| {
        see(&train_url(&id, mode, ply, misses, queue, sel, promo, wrong, flash))
    };
    let Some(pos) = board::position(&payload.line.start_fen, &payload.line.moves, ply) else {
        return see(&format!("/train/{id}?flash={}", encode_query("This line has an invalid move.")));
    };
    if ply >= payload.line.moves.len() || !board::is_user(&pos, &payload.line.side) {
        let skipped = board::skip_to_user(&payload.line.start_fen, &payload.line.moves, ply, &payload.line.side);
        return back(skipped, misses, "", "", "", "");
    }
    if form.action == "hint" {
        return if mode == "learn" { back(ply + 1, misses, "", "", "", "") } else { back(ply, misses, "", "", "", "") };
    }
    let dest = if !form.promotion.is_empty() && !form.to.is_empty() { form.to.as_str() } else { form.square.as_str() };
    let expected = &payload.line.moves[ply];
    match board::click(&pos, Some(&form.sel), dest, (!form.promotion.is_empty()).then_some(form.promotion.as_str())) {
        board::Click::Played(mov) if mov.uci == expected.uci => back(ply + 1, misses, "", "", "", ""),
        board::Click::Played(_) if mode == "learn" => back(ply, misses, "", "", dest, &format!("Not quite — the move is {}.", expected.san)),
        board::Click::Played(_) => back(ply + 1, misses + 1, "", "", "", &format!("Not quite — {} was the move.", expected.san)),
        board::Click::Select(square) => back(ply, misses, &square, "", "", ""),
        board::Click::Promo { from, to } => back(ply, misses, &from, &to, "", ""),
        board::Click::Ignore => back(ply, misses, &form.sel, &form.to, "", ""),
    }
}

async fn train_review(state: &AppState, user: &User, id: &str, rating: &str, queue: bool) -> Response {
    match studies::review(&state.db, user, id, rating).await {
        Ok(value) => {
            if queue {
                if let Ok(home) = studies::home(&state.db, user).await {
                    if let Some(next) = home.due.first() {
                        return see(&format!("/train/{}?queue=1", next.line_id));
                    }
                }
            }
            let due = fsrs::fmt_due(value.pointer("/card/dueAt").and_then(|item| item.as_i64()), now_ms());
            see(&format!("/train/{id}?done=1&rating={}&due={}", encode_query(rating), encode_query(&due)))
        }
        Err(error) => see(&format!("/train/{id}?flash={}", encode_query(&error.message))),
    }
}

async fn settings_page(State(state): State<AppState>, headers: HeaderMap, Query(query): Query<FlashQuery>) -> Response {
    let Some(user) = page_user(&state, &headers, "/settings").await else { return see_login("/settings"); };
    let rows = sqlx::query_as::<_, PasskeyRow>(
        "SELECT id, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at",
    )
    .bind(&user.id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let passkeys = rows
        .into_iter()
        .map(|row| PasskeyView {
            id: row.id,
            added: fmt_date(row.created_at),
            used: row.last_used_at.map(fmt_date).unwrap_or_default(),
        })
        .collect();
    render(SettingsTemplate {
        title: "Settings — Renshuchess".into(),
        user_name: user.name.clone(),
        active: String::new(),
        flash: query.flash,
        flash_ok: false,
        email: user.email,
        passkeys,
    })
}

async fn delete_account(State(state): State<AppState>, headers: HeaderMap, Form(form): Form<EmailForm>) -> Response {
    let Some(user) = page_user(&state, &headers, "/settings").await else { return see_login("/settings"); };
    if form.email.trim().to_lowercase() != user.email.to_lowercase() {
        return see(&format!("/settings?flash={}", encode_query("Type your email address to confirm.")));
    }
    let origin = request_origin(&headers, &state.config);
    if account::delete_account(&state.db, &user).await.is_err() {
        return see(&format!("/settings?flash={}", encode_query("Something went wrong")));
    }
    let mut response = see("/login?deleted=1");
    response.headers_mut().insert(
        header::SET_COOKIE,
        util::make_cookie(&origin, util::session_cookie_name(&origin), "", 0),
    );
    response
}

async fn delete_passkey(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    let Some(user) = page_user(&state, &headers, "/settings").await else { return see_login("/settings"); };
    let _ = auth::remove_passkey(&state.db, &user, &id).await;
    see("/settings")
}

async fn api_register_options(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, AppError> {
    let origin = request_origin(&headers, &state.config);
    let user = auth::require_user(&state.db, &headers, &origin).await?;
    let (body, cookie) = auth::register_options(&state.db, &state.webauthn, &user, &origin).await?;
    Ok(with_cookie(json_ok(body), cookie))
}

async fn api_register_verify(State(state): State<AppState>, headers: HeaderMap, Json(body): Json<Value>) -> Result<Response, AppError> {
    let origin = request_origin(&headers, &state.config);
    let user = auth::require_user(&state.db, &headers, &origin).await?;
    let cookie = auth::register_verify(&state.db, &state.webauthn, &user, &headers, &origin, body).await?;
    Ok(with_cookie(json_ok(json!({ "ok": true })), cookie))
}

async fn api_login_options(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, AppError> {
    let origin = request_origin(&headers, &state.config);
    let (body, cookie) = auth::login_options(&state.db, &state.webauthn, &headers, &origin).await?;
    Ok(with_cookie(json_ok(body), cookie))
}

async fn api_login_verify(State(state): State<AppState>, headers: HeaderMap, Json(body): Json<Value>) -> Result<Response, AppError> {
    let origin = request_origin(&headers, &state.config);
    let (session, challenge) = auth::login_verify(&state.db, &state.webauthn, &headers, &origin, body).await?;
    let mut response = json_ok(json!({ "ok": true }));
    response.headers_mut().append(header::SET_COOKIE, session);
    response.headers_mut().append(header::SET_COOKIE, challenge);
    Ok(response)
}

async fn api_export(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, AppError> {
    let user = api_user(&state, &headers).await?;
    let (bytes, filename) = account::export_account(&state.db, &user).await?;
    let disposition = HeaderValue::from_str(&format!("attachment; filename=\"{filename}\"")).unwrap_or(HeaderValue::from_static("attachment"));
    Ok((
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("application/zip")),
            (header::CONTENT_DISPOSITION, disposition),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        bytes,
    )
        .into_response())
}

async fn api_engine_san(State(state): State<AppState>, headers: HeaderMap, Json(body): Json<SanLineBody>) -> Result<Response, AppError> {
    let _user = api_user(&state, &headers).await?;
    if body.lines.len() > 5 || body.lines.iter().any(|line| line.len() > 32) {
        return Err(AppError::new(400, "Too many moves to convert"));
    }
    let lines: Vec<Vec<String>> = body.lines.iter().map(|line| board::san_line(&body.fen, line)).collect();
    Ok(json_ok(json!({ "lines": lines })))
}

async fn fallback(req: Request) -> Response {
    let path = req.uri().path().trim_start_matches('/');
    if path.starts_with("api/") || path.is_empty() {
        return if path.starts_with("api/") {
            json_error(StatusCode::NOT_FOUND, "Not found")
        } else {
            not_found_html()
        };
    }
    if let Some(file) = Assets::get(path) {
        if path.ends_with(".html") {
            return not_found_html();
        }
        return static_file(path, file.data.as_ref());
    }
    if path.starts_with("api/") {
        json_error(StatusCode::NOT_FOUND, "Not found")
    } else {
        not_found_html()
    }
}

async fn method_not_allowed(req: Request) -> Response {
    if req.uri().path().starts_with("/api/") {
        json_error(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed")
    } else {
        (StatusCode::METHOD_NOT_ALLOWED, "Method not allowed").into_response()
    }
}

async fn page_user(state: &AppState, headers: &HeaderMap, _path: &str) -> Option<User> {
    let origin = request_origin(headers, &state.config);
    auth::current_user(&state.db, headers, &origin).await.ok().flatten()
}

async fn api_user(state: &AppState, headers: &HeaderMap) -> Result<User, AppError> {
    let origin = request_origin(headers, &state.config);
    auth::require_user(&state.db, headers, &origin).await
}

async fn study_for_chapter(db: &SqlitePool, user_id: &str, chapter_id: &str) -> Option<String> {
    sqlx::query_scalar("SELECT s.id FROM chapters c JOIN studies s ON s.id = c.study_id WHERE c.id = ? AND s.user_id = ?")
        .bind(chapter_id)
        .bind(user_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
}

fn see_login(next: &str) -> Response {
    see(&format!("/login?next={}", encode_query(next)))
}

fn see(location: &str) -> Response {
    Redirect::to(location).into_response()
}

fn moved(location: &str) -> Response {
    (StatusCode::MOVED_PERMANENTLY, [(header::LOCATION, location)]).into_response()
}

fn json_ok(value: impl serde::Serialize) -> Response {
    json_status(StatusCode::OK, value)
}

fn json_status(status: StatusCode, value: impl serde::Serialize) -> Response {
    let body = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
    (
        status,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8")),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        body,
    )
        .into_response()
}

fn json_error(status: StatusCode, message: &str) -> Response {
    json_status(status, json!({ "error": message }))
}

fn with_cookie(mut response: Response, cookie: HeaderValue) -> Response {
    response.headers_mut().append(header::SET_COOKIE, cookie);
    response
}

fn render(template: impl Template) -> Response {
    match template.render() {
        Ok(body) => (
            [(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")],
            body,
        )
            .into_response(),
        Err(error) => {
            tracing::error!(%error, "template render failed");
            plain(StatusCode::INTERNAL_SERVER_ERROR, "Something went wrong")
        }
    }
}

fn plain(status: StatusCode, message: &str) -> Response {
    (status, [(header::CONTENT_TYPE, "text/plain; charset=utf-8")], message.to_string()).into_response()
}

fn static_html(name: &str) -> Response {
    match Assets::get(name) {
        Some(file) => (
            [
                (header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8")),
                (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
            ],
            file.data.into_owned(),
        )
            .into_response(),
        None => not_found_html(),
    }
}

fn static_file(path: &str, bytes: &[u8]) -> Response {
    let mime = mime_guess::from_path(path).first_raw().unwrap_or("application/octet-stream");
    let cache = if path.starts_with("pieces/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-store"
    };
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, HeaderValue::from_str(mime).unwrap_or(HeaderValue::from_static("application/octet-stream"))),
            (header::CACHE_CONTROL, HeaderValue::from_static(cache)),
        ],
        Body::from(bytes.to_vec()),
    )
        .into_response()
}

fn not_found_html() -> Response {
    let body = Assets::get("404.html")
        .map(|file| file.data.into_owned())
        .unwrap_or_else(|| b"Not found".to_vec());
    (
        StatusCode::NOT_FOUND,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8")),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
        ],
        body,
    )
        .into_response()
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

fn encode_query(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn fmt_date(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|time| time.format("%d %b %Y").to_string())
        .unwrap_or_default()
}

fn auth_board() -> String {
    board::decorative("r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 4 4", true)
}

fn on(value: &str) -> bool {
    value == "1"
}

fn inputs(moves: &[MoveRec]) -> Vec<MoveIn> {
    moves.iter().map(|mov| MoveIn { uci: mov.uci.clone(), comment: Some(mov.comment.clone()) }).collect()
}

async fn save_moves(state: &AppState, user: &User, id: &str, expected_updated_at: i64, moves: Vec<MoveRec>) -> Result<(), AppError> {
    studies::update_line(&state.db, user, id, expected_updated_at, None, None, None, Some(inputs(&moves))).await.map(|_| ())
}

fn uci_ends(uci: &str) -> Option<(String, String)> {
    (uci.len() >= 4).then(|| (uci[..2].to_string(), uci[2..4].to_string()))
}

fn editor_url(id: &str, flip: bool, engine: bool, sel: &str, promo: &str, ply: &str, flash: &str) -> String {
    let mut url = format!("/editor/{id}?flip={}&engine={}", u8::from(flip), u8::from(engine));
    for (key, value) in [("sel", sel), ("promo", promo), ("ply", ply), ("flash", flash)] {
        if !value.is_empty() {
            url.push('&');
            url.push_str(key);
            url.push('=');
            url.push_str(&encode_query(value));
        }
    }
    url
}

fn train_mode(value: &str, learning: bool) -> &'static str {
    if value == "learn" || (value != "quiz" && learning) { "learn" } else { "quiz" }
}

fn train_url(id: &str, mode: &str, ply: usize, misses: i64, queue: bool, sel: &str, promo: &str, wrong: &str, flash: &str) -> String {
    let mut url = format!("/train/{id}?mode={mode}&ply={ply}&misses={misses}");
    if queue { url.push_str("&queue=1"); }
    for (key, value) in [("sel", sel), ("promo", promo), ("wrong", wrong), ("flash", flash)] {
        if !value.is_empty() {
            url.push('&');
            url.push_str(key);
            url.push('=');
            url.push_str(&encode_query(value));
        }
    }
    url
}

fn rating_name(key: &str) -> &'static str {
    match key {
        "again" => "Again",
        "hard" => "Hard",
        "easy" => "Easy",
        "good" => "Good",
        _ => "Done",
    }
}

#[derive(Template)]
#[template(path = "magic.html")]
struct MagicTemplate {
    token: String,
    email: String,
}

#[derive(Template)]
#[template(path = "auth.html")]
struct AuthTemplate {
    mode: String,
    error: String,
    error_ok: bool,
    sent: bool,
    email: String,
    name: String,
    next: String,
    next_query: String,
    board_html: String,
}

#[derive(Template)]
#[template(path = "landing.html")]
struct LandingTemplate {
    signed_in: bool,
    hero_board: String,
    why_board: String,
}

#[derive(Template)]
#[template(path = "home.html")]
struct HomeTemplate {
    title: String,
    user_name: String,
    active: String,
    flash: String,
    flash_ok: bool,
    date_label: String,
    first_name: String,
    greeting: String,
    subtitle: String,
    due_count: i64,
    learning_count: i64,
    study_count: i64,
    first_due: String,
    first_due_label: String,
    first_due_title: String,
    due_more: i64,
    new_more: i64,
    due: Vec<HomeLine>,
    fresh: Vec<HomeLine>,
    has_passkey: bool,
}

#[derive(Template)]
#[template(path = "studies.html")]
struct StudiesTemplate {
    title: String,
    user_name: String,
    active: String,
    flash: String,
    flash_ok: bool,
    studies: Vec<StudyCard>,
}

#[derive(Template)]
#[template(path = "study.html")]
struct StudyTemplate {
    title: String,
    user_name: String,
    active: String,
    flash: String,
    flash_ok: bool,
    study_id: String,
    study_title: String,
    study_description: String,
    chapters: Vec<ChapterDetail>,
}

#[derive(Template)]
#[template(path = "editor.html")]
struct EditorTemplate {
    title: String,
    user_name: String,
    active: String,
    flash: String,
    flash_ok: bool,
    study_id: String,
    study_title: String,
    chapter_title: String,
    line_id: String,
    line_title: String,
    phase: String,
    side: String,
    start_fen: String,
    move_count: usize,
    save_state: String,
    board_html: String,
    moves: Vec<EditorMove>,
    has_note: bool,
    note_san: String,
    note_comment: String,
    note_ply: String,
    ply_value: String,
    flip: bool,
    engine: bool,
    flip_href: String,
    engine_href: String,
    engine_sans: String,
    sel: String,
    promo: String,
}

struct EditorMove {
    ply: usize,
    label: String,
    san: String,
    has_note: bool,
    selected: bool,
}

#[derive(Template)]
#[template(path = "train.html")]
struct TrainTemplate {
    title: String,
    user_name: String,
    active: String,
    flash: String,
    flash_ok: bool,
    study_id: String,
    study_title: String,
    chapter_title: String,
    line_id: String,
    line_title: String,
    side: String,
    subtitle: String,
    mode: String,
    quiz: bool,
    ply: usize,
    progress: String,
    misses: i64,
    queue: bool,
    status: String,
    status_kind: String,
    your_turn: bool,
    hint: bool,
    empty: bool,
    learn_done: bool,
    quiz_done: bool,
    rated: bool,
    rating_label: String,
    due_label: String,
    next_line: String,
    accuracy: i64,
    suggested: String,
    again_label: String,
    hard_label: String,
    good_label: String,
    easy_label: String,
    board_html: String,
    notes: Vec<NoteRow>,
    sel: String,
    promo: String,
}

struct NoteRow {
    number: String,
    label: String,
    sans: Vec<NoteSan>,
    comments: Vec<NoteComment>,
}

struct NoteSan {
    san: String,
    yours: bool,
}

struct NoteComment {
    san: String,
    text: String,
}

#[derive(Template)]
#[template(path = "settings.html")]
struct SettingsTemplate {
    title: String,
    user_name: String,
    active: String,
    flash: String,
    flash_ok: bool,
    email: String,
    passkeys: Vec<PasskeyView>,
}

struct PasskeyView {
    id: String,
    added: String,
    used: String,
}

#[derive(sqlx::FromRow)]
struct PasskeyRow {
    id: String,
    created_at: i64,
    last_used_at: Option<i64>,
}

#[derive(Deserialize)]
struct AuthQuery {
    #[serde(default)]
    next: String,
    #[serde(default)]
    error: String,
    #[serde(default)]
    deleted: String,
}

#[derive(Deserialize)]
struct AuthForm {
    #[serde(default)]
    email: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    next: String,
}

#[derive(Deserialize)]
struct FlashQuery {
    #[serde(default)]
    flash: String,
}

#[derive(Deserialize)]
struct EditorQuery {
    #[serde(default)]
    sel: String,
    #[serde(default)]
    promo: String,
    #[serde(default)]
    flip: String,
    #[serde(default)]
    engine: String,
    #[serde(default)]
    ply: String,
    #[serde(default)]
    flash: String,
    #[serde(default)]
    saved: String,
}

#[derive(Deserialize)]
struct TrainQuery {
    #[serde(default)]
    mode: String,
    #[serde(default)]
    ply: String,
    #[serde(default)]
    misses: String,
    #[serde(default)]
    queue: String,
    #[serde(default)]
    sel: String,
    #[serde(default)]
    promo: String,
    #[serde(default)]
    wrong: String,
    #[serde(default)]
    flash: String,
    #[serde(default)]
    done: String,
    #[serde(default)]
    rating: String,
    #[serde(default)]
    due: String,
}

#[derive(Deserialize)]
struct TokenQuery {
    #[serde(default)]
    token: String,
}

#[derive(Deserialize)]
struct StudyForm {
    #[serde(default)]
    title: String,
    #[serde(default)]
    description: String,
}

#[derive(Deserialize)]
struct TitleForm {
    #[serde(default)]
    title: String,
}

#[derive(Deserialize)]
struct LineForm {
    #[serde(default)]
    title: String,
    #[serde(default)]
    side: String,
    #[serde(default, alias = "startFen")]
    start_fen: String,
    #[serde(default)]
    pgn: String,
}

#[derive(Deserialize)]
struct EditorForm {
    #[serde(default)]
    action: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    side: String,
    #[serde(default)]
    start_fen: String,
    #[serde(default)]
    square: String,
    #[serde(default)]
    sel: String,
    #[serde(default)]
    to: String,
    #[serde(default)]
    promotion: String,
    #[serde(default)]
    uci: String,
    #[serde(default)]
    comment: String,
    #[serde(default)]
    ply: String,
    #[serde(default)]
    flip: String,
    #[serde(default)]
    engine: String,
    #[serde(default)]
    promo: String,
}

#[derive(Deserialize)]
struct TrainForm {
    #[serde(default)]
    action: String,
    #[serde(default)]
    mode: String,
    #[serde(default)]
    ply: String,
    #[serde(default)]
    misses: String,
    #[serde(default)]
    queue: String,
    #[serde(default)]
    square: String,
    #[serde(default)]
    sel: String,
    #[serde(default)]
    to: String,
    #[serde(default)]
    promotion: String,
    #[serde(default)]
    rating: String,
}

#[derive(Deserialize)]
struct SanLineBody {
    #[serde(default)]
    fen: String,
    #[serde(default)]
    lines: Vec<Vec<String>>,
}

#[derive(Deserialize)]
struct EmailForm {
    #[serde(default)]
    email: String,
}
