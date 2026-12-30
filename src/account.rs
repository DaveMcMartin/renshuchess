use sqlx::SqlitePool;

use crate::auth::User;
use crate::error::AppError;
use crate::moves::START_FEN;
use crate::util::{iso, now_ms};

pub async fn delete_account(db: &SqlitePool, user: &User) -> Result<(), AppError> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("DELETE FROM rate_limits WHERE key = ?")
        .bind(format!("link-email:{}", user.email.to_lowercase()))
        .execute(&mut *tx)
        .await?;
    let removed = sqlx::query("DELETE FROM users WHERE id = ?")
        .bind(&user.id)
        .execute(&mut *tx)
        .await?;
    if removed.rows_affected() != 1 {
        return Err(AppError::new(404, "Account not found"));
    }
    tx.commit().await?;
    Ok(())
}

pub async fn export_account(db: &SqlitePool, user: &User) -> Result<(Vec<u8>, String), AppError> {
    let mut tx = db.begin_with("BEGIN DEFERRED").await?;
    let account = sqlx::query_as::<_, AccountRow>(
        "SELECT id, name, email, email_verified_at, created_at FROM users WHERE id = ?",
    )
    .bind(&user.id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::new(404, "Account not found"))?;
    let passkeys = sqlx::query_as::<_, (Option<i64>, Option<i64>)>(
        "SELECT created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at",
    )
    .bind(&user.id)
    .fetch_all(&mut *tx)
    .await?;
    let studies = sqlx::query_as::<_, StudyRow>(
        "SELECT id, title, description, sort_order, created_at, updated_at FROM studies WHERE user_id = ? ORDER BY sort_order, created_at",
    )
    .bind(&user.id)
    .fetch_all(&mut *tx)
    .await?;
    let chapters = sqlx::query_as::<_, ChapterRow>(
        "SELECT c.id, c.study_id, c.title, c.sort_order, c.created_at
         FROM chapters c JOIN studies s ON s.id = c.study_id
         WHERE s.user_id = ? ORDER BY s.sort_order, s.created_at, c.sort_order, c.created_at",
    )
    .bind(&user.id)
    .fetch_all(&mut *tx)
    .await?;
    let lines = sqlx::query_as::<_, LineRow>(
        "SELECT l.id, l.title, l.side, l.start_fen, l.moves, l.move_count, l.created_at, l.updated_at,
                c.id AS chapter_id, c.title AS chapter_title, s.id AS study_id, s.title AS study_title,
                cd.phase, cd.state, cd.stability, cd.difficulty, cd.due_at, cd.last_review_at,
                cd.reps, cd.lapses, cd.learning_steps, cd.scheduled_days, cd.last_rating
         FROM lines l
         JOIN chapters c ON c.id = l.chapter_id
         JOIN studies s ON s.id = c.study_id
         LEFT JOIN cards cd ON cd.line_id = l.id AND cd.user_id = ?
         WHERE s.user_id = ?
         ORDER BY s.sort_order, s.created_at, c.sort_order, c.created_at, l.created_at",
    )
    .bind(&user.id)
    .bind(&user.id)
    .fetch_all(&mut *tx)
    .await?;
    let reviews = sqlx::query_as::<_, ReviewRow>(
        "SELECT r.id, r.rating, r.reviewed_at, r.elapsed_days, r.scheduled_days, r.state,
                l.id AS line_id, l.title AS line_title, c.title AS chapter_title,
                s.id AS study_id, s.title AS study_title
         FROM reviews r
         JOIN cards cd ON cd.id = r.card_id
         JOIN lines l ON l.id = cd.line_id
         JOIN chapters c ON c.id = l.chapter_id
         JOIN studies s ON s.id = c.study_id
         WHERE r.user_id = ?
         ORDER BY r.reviewed_at",
    )
    .bind(&user.id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;

    let generated_at = iso(Some(now_ms()));
    let mut entries = vec![
        ("README.txt".into(), readme(&account, &generated_at)),
        (
            "account.csv".into(),
            csv(
                &["id", "name", "email", "email_verified_at", "created_at"],
                &[vec![
                    Cell::text(&account.id),
                    Cell::text(&account.name),
                    Cell::text(&account.email),
                    Cell::text(&iso(account.email_verified_at)),
                    Cell::text(&iso(Some(account.created_at))),
                ]],
            ),
        ),
        (
            "passkeys.csv".into(),
            csv(
                &["created_at", "last_used_at"],
                &passkeys
                    .iter()
                    .map(|(created, used)| {
                        vec![Cell::text(&iso(*created)), Cell::text(&iso(*used))]
                    })
                    .collect::<Vec<_>>(),
            ),
        ),
    ];

    let study_rows = studies
        .iter()
        .map(|study| {
            vec![
                Cell::text(&study.id),
                Cell::text(&study.title),
                Cell::text(&study.description),
                Cell::num(study.sort_order.to_string()),
                Cell::text(&iso(Some(study.created_at))),
                Cell::text(&iso(Some(study.updated_at))),
            ]
        })
        .collect::<Vec<_>>();
    entries.push((
        "studies.csv".into(),
        csv(
            &["id", "title", "description", "sort_order", "created_at", "updated_at"],
            &study_rows,
        ),
    ));

    let chapter_rows = chapters
        .iter()
        .map(|chapter| {
            vec![
                Cell::text(&chapter.id),
                Cell::text(&chapter.study_id),
                Cell::text(&chapter.title),
                Cell::num(chapter.sort_order.to_string()),
                Cell::text(&iso(Some(chapter.created_at))),
            ]
        })
        .collect::<Vec<_>>();
    entries.push((
        "chapters.csv".into(),
        csv(&["id", "study_id", "title", "sort_order", "created_at"], &chapter_rows),
    ));

    let line_strings = lines
        .iter()
        .map(|line| LineStrings {
            stability: num(line.stability),
            difficulty: num(line.difficulty),
            created: iso(Some(line.created_at)),
            updated: iso(Some(line.updated_at)),
            due: iso(line.due_at),
            reviewed: iso(line.last_review_at),
            phase: line.phase.clone().unwrap_or_default(),
            state: opt_i64(line.state),
            reps: opt_i64(line.reps),
            lapses: opt_i64(line.lapses),
            steps: opt_i64(line.learning_steps),
            scheduled: opt_i64(line.scheduled_days),
            rating: opt_i64(line.last_rating),
            move_count: line.move_count.to_string(),
        })
        .collect::<Vec<_>>();
    let line_rows = lines
        .iter()
        .zip(&line_strings)
        .map(|(line, text)| {
            vec![
                Cell::text(&line.id),
                Cell::text(&line.study_id),
                Cell::text(&line.study_title),
                Cell::text(&line.chapter_id),
                Cell::text(&line.chapter_title),
                Cell::text(&line.title),
                Cell::text(&line.side),
                Cell::text(&line.start_fen),
                Cell::num(text.move_count.clone()),
                Cell::text(&line.moves),
                Cell::text(&text.created),
                Cell::text(&text.updated),
                Cell::text(&text.phase),
                Cell::num(text.state.clone()),
                Cell::num(text.stability.clone()),
                Cell::num(text.difficulty.clone()),
                Cell::text(&text.due),
                Cell::text(&text.reviewed),
                Cell::num(text.reps.clone()),
                Cell::num(text.lapses.clone()),
                Cell::num(text.steps.clone()),
                Cell::num(text.scheduled.clone()),
                Cell::num(text.rating.clone()),
            ]
        })
        .collect::<Vec<_>>();
    entries.push((
        "lines.csv".into(),
        csv(
            &[
                "id", "study_id", "study_title", "chapter_id", "chapter_title", "title", "side",
                "start_fen", "move_count", "moves_json", "created_at", "updated_at", "phase", "state",
                "stability", "difficulty", "due_at", "last_review_at", "reps", "lapses",
                "learning_steps", "scheduled_days", "last_rating",
            ],
            &line_rows,
        ),
    ));

    let review_strings = reviews
        .iter()
        .map(|review| ReviewStrings {
            id: review.id.to_string(),
            rating: review.rating.to_string(),
            reviewed: iso(Some(review.reviewed_at)),
            elapsed: review.elapsed_days.to_string(),
            scheduled: review.scheduled_days.to_string(),
            state: review.state.to_string(),
        })
        .collect::<Vec<_>>();
    let review_rows = reviews
        .iter()
        .zip(&review_strings)
        .map(|(review, text)| {
            vec![
                Cell::num(text.id.clone()),
                Cell::text(&review.study_id),
                Cell::text(&review.study_title),
                Cell::text(&review.chapter_title),
                Cell::text(&review.line_id),
                Cell::text(&review.line_title),
                Cell::num(text.rating.clone()),
                Cell::text(&text.reviewed),
                Cell::num(text.elapsed.clone()),
                Cell::num(text.scheduled.clone()),
                Cell::num(text.state.clone()),
            ]
        })
        .collect::<Vec<_>>();
    entries.push((
        "reviews.csv".into(),
        csv(
            &[
                "id", "study_id", "study_title", "chapter_title", "line_id", "line_title", "rating",
                "reviewed_at", "elapsed_days", "scheduled_days", "state",
            ],
            &review_rows,
        ),
    ));

    let mut chapter_index = std::collections::HashMap::<String, Vec<&ChapterRow>>::new();
    for chapter in &chapters {
        chapter_index.entry(chapter.study_id.clone()).or_default().push(chapter);
    }
    let mut folders = std::collections::HashMap::new();
    for (index, study) in studies.iter().enumerate() {
        let folder = format!("studies/{:02} {}", index + 1, safe_name(&study.title, "Untitled study"));
        for (chapter_index, chapter) in chapter_index.get(&study.id).into_iter().flatten().enumerate() {
            folders.insert(
                chapter.id.clone(),
                format!("{folder}/{:02} {}", chapter_index + 1, safe_name(&chapter.title, "Untitled chapter")),
            );
        }
    }
    let mut counters = std::collections::HashMap::<String, usize>::new();
    for line in &lines {
        let Some(folder) = folders.get(&line.chapter_id) else { continue };
        let index = counters.entry(line.chapter_id.clone()).or_insert(0);
        *index += 1;
        let name = format!("{folder}/{:02} {}.pgn", *index, safe_name(&line.title, "Untitled line"));
        entries.push((name, pgn_for_line(line)));
    }

    let bytes = zip_store(&entries.iter().map(|(name, data)| (name.as_str(), data.as_str())).collect::<Vec<_>>());
    Ok((bytes, format!("renshuchess-export-{}.zip", &generated_at[..10])))
}

struct LineStrings {
    stability: String,
    difficulty: String,
    created: String,
    updated: String,
    due: String,
    reviewed: String,
    phase: String,
    state: String,
    reps: String,
    lapses: String,
    steps: String,
    scheduled: String,
    rating: String,
    move_count: String,
}

struct ReviewStrings {
    id: String,
    rating: String,
    reviewed: String,
    elapsed: String,
    scheduled: String,
    state: String,
}

pub enum Cell {
    Text(String),
    Number(String),
}

impl Cell {
    fn text(value: impl AsRef<str>) -> Self {
        Self::Text(value.as_ref().to_string())
    }

    fn num(value: impl ToString) -> Self {
        Self::Number(value.to_string())
    }
}

pub fn csv(columns: &[&str], rows: &[Vec<Cell>]) -> String {
    let mut out = String::from("\u{FEFF}");
    push_row(&mut out, &columns.iter().map(|column| quoted(&neutralise(column))).collect::<Vec<_>>());
    for row in rows {
        let cells = row
            .iter()
            .map(|cell| match cell {
                Cell::Text(value) => quoted(&neutralise(value)),
                Cell::Number(value) => quoted(value),
            })
            .collect::<Vec<_>>();
        push_row(&mut out, &cells);
    }
    out
}

fn push_row(out: &mut String, cells: &[String]) {
    out.push_str(&cells.join(","));
    out.push_str("\r\n");
}

fn quoted(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn neutralise(value: &str) -> String {
    let trimmed = value.trim_start();
    if trimmed.starts_with(['=', '+', '-', '@', '\t', '\r', '\n']) {
        format!("'{value}")
    } else {
        value.to_string()
    }
}

pub fn safe_name(value: &str, fallback: &str) -> String {
    let cleaned = one_line(value)
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '\u{7f}')
        .map(|ch| if "\\/:*?\"<>|".contains(ch) { '-' } else { ch })
        .collect::<String>();
    let trimmed = cleaned.trim_end_matches(['.', ' ']);
    let name = trimmed.chars().take(80).collect::<String>().trim().to_string();
    if name.is_empty() { fallback.into() } else { name }
}

fn one_line(value: &str) -> String {
    value
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn pgn_for_line(line: &LineRow) -> String {
    let mut headers = vec![
        pgn_header("Event", &format!("{} / {}", line.study_title, line.chapter_title)),
        pgn_header("Site", "Renshuchess"),
        pgn_header("Date", &iso(Some(line.created_at)).chars().take(10).collect::<String>().replace('-', ".")),
        pgn_header("Round", "-"),
        pgn_header("White", if line.side == "black" { "Opponent" } else { "You" }),
        pgn_header("Black", if line.side == "black" { "You" } else { "Opponent" }),
        pgn_header("Result", "*"),
        pgn_header("Annotator", "Renshuchess"),
        pgn_header("X-Renshuchess-Side", &line.side),
    ];
    if line.start_fen != START_FEN {
        headers.push(pgn_header("SetUp", "1"));
        headers.push(pgn_header("FEN", &line.start_fen));
    }
    let moves: Vec<MoveJson> = serde_json::from_str(&line.moves).unwrap_or_default();
    let mut parts = Vec::new();
    let fen_parts: Vec<&str> = line.start_fen.split(' ').collect();
    let mut number = fen_parts.get(5).and_then(|value| value.parse::<i64>().ok()).unwrap_or(1);
    let mut white = fen_parts.get(1).copied() != Some("b");
    for mov in moves {
        let comment = one_line(&mov.comment).replace(['{', '}'], "");
        let prefix = if white {
            format!("{number}.")
        } else if parts.is_empty() {
            format!("{number}...")
        } else {
            String::new()
        };
        let san = if mov.san.is_empty() { mov.uci } else { mov.san };
        let text = format!("{prefix} {san}").trim().to_string();
        parts.push(if comment.is_empty() { text } else { format!("{text} {{{comment}}}") });
        if !white {
            number += 1;
        }
        white = !white;
    }
    format!(
        "{}\n\n{}*\n",
        headers.join("\n"),
        if parts.is_empty() { String::new() } else { format!("{} ", parts.join(" ")) }
    )
}

fn pgn_header(name: &str, value: &str) -> String {
    let value = one_line(value).replace('\\', "\\\\").replace('"', "\\\"");
    format!("[{name} \"{value}\"]")
}

fn readme(account: &AccountRow, generated_at: &str) -> String {
    format!(
        "Renshuchess account export
Generated: {generated_at}
Account: {name} <{email}>

Files
-----
account.csv               Account profile and timestamps.
passkeys.csv              Passkey summary: creation and last-used times.
studies.csv               Studies, in display order.
chapters.csv              Chapters, in display order.
lines.csv                 Line metadata, move JSON, and FSRS card scheduling data.
reviews.csv               Every review rating and the resulting scheduling data.
studies/.../*.pgn         One PGN per line, grouped into study and chapter folders.

Notes
-----
- Times are ISO 8601 UTC.
- moves_json in lines.csv is the exact move and note data stored by Renshuchess.
- Text cells that could be read as spreadsheet formulas are prefixed with an
  apostrophe so opening a CSV cannot execute a formula. The original value is
  otherwise unchanged.
- PGN notes are written as {{comments}}. Braces inside a note are removed so the PGN
  stays valid; the exact note text is in lines.csv.
- No passwords are stored. Raw session and magic-link tokens are never stored.
- For safety, this export leaves out session token hashes, magic-link token hashes,
  WebAuthn challenge values, and passkey credential IDs, public keys, counters, and transport hints.
  Those are sign-in security records, not content you need to keep.
- The application source, including the database schema, is at
  https://github.com/DaveMcMartin/renshuchess
",
        name = account.name,
        email = account.email
    )
}

fn num(value: Option<f64>) -> String {
    let Some(value) = value else { return String::new() };
    if value.fract() == 0.0 && value.abs() < 1e15 {
        return format!("{}", value as i64);
    }
    let text = format!("{value:.8}");
    text.trim_end_matches('0').trim_end_matches('.').to_string()
}

fn opt_i64(value: Option<i64>) -> String {
    value.map(|value| value.to_string()).unwrap_or_default()
}

fn zip_store(entries: &[(&str, &str)]) -> Vec<u8> {
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    let mut cursor = Cursor::new(Vec::new());
    let mut zip = ZipWriter::new(&mut cursor);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, data) in entries {
        zip.start_file(*name, options).ok();
        zip.write_all(data.as_bytes()).ok();
    }
    zip.finish().ok();
    cursor.into_inner()
}

#[derive(sqlx::FromRow)]
struct AccountRow {
    id: String,
    name: String,
    email: String,
    email_verified_at: Option<i64>,
    created_at: i64,
}

#[derive(sqlx::FromRow)]
struct StudyRow {
    id: String,
    title: String,
    description: String,
    sort_order: i64,
    created_at: i64,
    updated_at: i64,
}

#[derive(sqlx::FromRow)]
struct ChapterRow {
    id: String,
    study_id: String,
    title: String,
    sort_order: i64,
    created_at: i64,
}

#[derive(sqlx::FromRow)]
pub struct LineRow {
    id: String,
    title: String,
    side: String,
    start_fen: String,
    moves: String,
    move_count: i64,
    created_at: i64,
    updated_at: i64,
    chapter_id: String,
    chapter_title: String,
    study_id: String,
    study_title: String,
    phase: Option<String>,
    state: Option<i64>,
    stability: Option<f64>,
    difficulty: Option<f64>,
    due_at: Option<i64>,
    last_review_at: Option<i64>,
    reps: Option<i64>,
    lapses: Option<i64>,
    learning_steps: Option<i64>,
    scheduled_days: Option<i64>,
    last_rating: Option<i64>,
}

#[derive(sqlx::FromRow)]
struct ReviewRow {
    id: i64,
    rating: i64,
    reviewed_at: i64,
    elapsed_days: i64,
    scheduled_days: i64,
    state: i64,
    line_id: String,
    line_title: String,
    chapter_title: String,
    study_id: String,
    study_title: String,
}

#[derive(serde::Deserialize)]
struct MoveJson {
    #[serde(default)]
    uci: String,
    #[serde(default)]
    san: String,
    #[serde(default)]
    comment: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_quotes_and_neutralises_formulas() {
        let value = csv(&["a", "b"], &[vec![Cell::text("x"), Cell::text("say \"hi\", ok")]]);
        assert_eq!(value, "\u{FEFF}\"a\",\"b\"\r\n\"x\",\"say \"\"hi\"\", ok\"\r\n");
        let formula = csv(&["text", "number"], &[vec![Cell::text("=2+2"), Cell::num("-5")]]);
        assert!(formula.contains("\"'=2+2\",\"-5\""));
    }

    #[test]
    fn safe_name_strips_path_characters() {
        assert_eq!(safe_name("A/B: C?", "Fallback"), "A-B- C-");
        assert_eq!(safe_name("..", "Fallback"), "Fallback");
    }
}
