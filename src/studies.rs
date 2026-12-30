use serde::Serialize;
use serde_json::json;
use sqlx::SqlitePool;

use crate::auth::User;
use crate::error::AppError;
use crate::fsrs::{self, Card as FsrsCard};
use crate::moves::{self, MoveIn, MoveRec};
use crate::util::{clean_text, now_ms, random_hex};

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct StudyCard {
    pub id: String,
    pub title: String,
    pub description: String,
    pub created_at: i64,
    pub chapter_count: i64,
    pub line_count: i64,
    pub due_count: i64,
    pub new_count: i64,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct StudyInfo {
    pub id: String,
    pub title: String,
    pub description: String,
    pub created_at: i64,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct LineSummary {
    pub id: String,
    pub title: String,
    pub side: String,
    pub move_count: i64,
    pub updated_at: i64,
    pub chapter_id: String,
    pub phase: Option<String>,
    pub due_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterDetail {
    pub id: String,
    pub title: String,
    pub sort_order: i64,
    pub lines: Vec<LineSummary>,
}

#[derive(Clone, Debug, Serialize)]
pub struct StudyDetail {
    pub study: StudyInfo,
    pub chapters: Vec<ChapterDetail>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineDto {
    pub id: String,
    pub chapter_id: String,
    pub title: String,
    pub side: String,
    pub start_fen: String,
    pub moves: Vec<MoveRec>,
    pub move_count: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Named {
    pub id: String,
    pub title: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardDto {
    pub phase: String,
    pub due_at: Option<i64>,
    pub state: i64,
    pub reps: i64,
    pub lapses: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct LinePayload {
    pub line: LineDto,
    pub chapter: Named,
    pub study: Named,
    pub card: Option<CardDto>,
    pub previews: fsrs::Previews,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct HomeLine {
    pub line_id: String,
    pub due_at: Option<i64>,
    pub title: String,
    pub side: String,
    pub move_count: i64,
    pub chapter_id: String,
    pub chapter_title: String,
    pub study_id: String,
    pub study_title: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct HomeCounts {
    pub due: i64,
    pub learning: i64,
    pub studies: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeData {
    pub due: Vec<HomeLine>,
    pub new_lines: Vec<HomeLine>,
    pub counts: HomeCounts,
}

pub async fn list_studies(db: &SqlitePool, user: &User) -> Result<Vec<StudyCard>, AppError> {
    let now = now_ms();
    Ok(sqlx::query_as::<_, StudyCard>(
        "SELECT s.id, s.title, s.description, s.created_at AS created_at,
            (SELECT COUNT(*) FROM chapters c WHERE c.study_id = s.id) AS chapter_count,
            (SELECT COUNT(*) FROM lines l JOIN chapters c ON c.id = l.chapter_id WHERE c.study_id = s.id) AS line_count,
            (SELECT COUNT(*) FROM cards cd JOIN lines l ON l.id = cd.line_id JOIN chapters c ON c.id = l.chapter_id
              WHERE c.study_id = s.id AND cd.user_id = ? AND cd.phase = 'quiz' AND cd.due_at <= ?) AS due_count,
            (SELECT COUNT(*) FROM cards cd JOIN lines l ON l.id = cd.line_id JOIN chapters c ON c.id = l.chapter_id
              WHERE c.study_id = s.id AND cd.user_id = ? AND cd.phase = 'learning') AS new_count
         FROM studies s WHERE s.user_id = ? ORDER BY s.sort_order, s.created_at",
    )
    .bind(&user.id)
    .bind(now)
    .bind(&user.id)
    .bind(&user.id)
    .fetch_all(db)
    .await?)
}

pub async fn create_study(db: &SqlitePool, user: &User, title: &str, description: &str) -> Result<StudyInfo, AppError> {
    let title = clean_text(Some(title), 100, true)?;
    let description = clean_text(Some(description), 500, false)?;
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let sort: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM studies WHERE user_id = ?",
    )
    .bind(&user.id)
    .fetch_one(&mut *tx)
    .await?;
    let id = format!("st_{}", random_hex(8));
    let now = now_ms();
    sqlx::query(
        "INSERT INTO studies (id, user_id, title, description, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&user.id)
    .bind(&title)
    .bind(&description)
    .bind(sort)
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(StudyInfo { id, title, description, created_at: now })
}

pub async fn get_study(db: &SqlitePool, user: &User, study_id: &str) -> Result<StudyDetail, AppError> {
    let study = owned_study(db, user, study_id).await?;
    let chapters = sqlx::query_as::<_, ChapterRow>(
        "SELECT id, title, sort_order FROM chapters WHERE study_id = ? ORDER BY sort_order, created_at",
    )
    .bind(study_id)
    .fetch_all(db)
    .await?;
    let lines = sqlx::query_as::<_, LineSummary>(
        "SELECT l.id, l.title, l.side, l.move_count, l.updated_at, l.chapter_id, cd.phase, cd.due_at
         FROM lines l JOIN chapters c ON c.id = l.chapter_id
         LEFT JOIN cards cd ON cd.line_id = l.id AND cd.user_id = ?
         WHERE c.study_id = ? ORDER BY l.created_at",
    )
    .bind(&user.id)
    .bind(study_id)
    .fetch_all(db)
    .await?;
    let chapters = chapters
        .into_iter()
        .map(|chapter| ChapterDetail {
            lines: lines
                .iter()
                .filter(|line| line.chapter_id == chapter.id)
                .cloned()
                .collect(),
            id: chapter.id,
            title: chapter.title,
            sort_order: chapter.sort_order,
        })
        .collect();
    Ok(StudyDetail { study, chapters })
}

pub async fn update_study(
    db: &SqlitePool,
    user: &User,
    study_id: &str,
    title: &str,
    description: &str,
) -> Result<(), AppError> {
    owned_study(db, user, study_id).await?;
    let title = clean_text(Some(title), 100, true)?;
    let description = clean_text(Some(description), 500, false)?;
    sqlx::query("UPDATE studies SET title = ?, description = ?, updated_at = ? WHERE id = ? AND user_id = ?")
        .bind(title)
        .bind(description)
        .bind(now_ms())
        .bind(study_id)
        .bind(&user.id)
        .execute(db)
        .await?;
    Ok(())
}

pub async fn delete_study(db: &SqlitePool, user: &User, study_id: &str) -> Result<(), AppError> {
    let removed = sqlx::query("DELETE FROM studies WHERE id = ? AND user_id = ?")
        .bind(study_id)
        .bind(&user.id)
        .execute(db)
        .await?;
    if removed.rows_affected() != 1 {
        return Err(AppError::new(404, "Study not found"));
    }
    Ok(())
}

pub async fn create_chapter(db: &SqlitePool, user: &User, study_id: &str, title: &str) -> Result<Named, AppError> {
    owned_study(db, user, study_id).await?;
    let title = clean_text(Some(title), 100, true)?;
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let sort: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM chapters WHERE study_id = ?",
    )
    .bind(study_id)
    .fetch_one(&mut *tx)
    .await?;
    let id = format!("ch_{}", random_hex(8));
    sqlx::query("INSERT INTO chapters (id, study_id, title, sort_order, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(&id)
        .bind(study_id)
        .bind(&title)
        .bind(sort)
        .bind(now_ms())
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Named { id, title })
}

pub async fn update_chapter(db: &SqlitePool, user: &User, chapter_id: &str, title: &str) -> Result<(), AppError> {
    owned_chapter(db, user, chapter_id).await?;
    let title = clean_text(Some(title), 100, true)?;
    sqlx::query("UPDATE chapters SET title = ? WHERE id = ?")
        .bind(title)
        .bind(chapter_id)
        .execute(db)
        .await?;
    Ok(())
}

pub async fn delete_chapter(db: &SqlitePool, user: &User, chapter_id: &str) -> Result<(), AppError> {
    owned_chapter(db, user, chapter_id).await?;
    sqlx::query("DELETE FROM chapters WHERE id = ?")
        .bind(chapter_id)
        .execute(db)
        .await?;
    Ok(())
}

pub async fn create_line(
    db: &SqlitePool,
    user: &User,
    chapter_id: &str,
    title: &str,
    side: &str,
    start_fen: Option<&str>,
    moves: &[MoveIn],
) -> Result<Named, AppError> {
    owned_chapter(db, user, chapter_id).await?;
    let title = {
        let title = clean_text(Some(title), 100, false)?;
        if title.is_empty() { "Untitled line".into() } else { title }
    };
    let side = normalize_side(side)?;
    let start_fen = moves::normalize_fen(start_fen)?;
    let moves = moves::normalize_moves(&start_fen, moves)?;
    let line_id = format!("ln_{}", random_hex(8));
    let card_id = format!("cd_{}", random_hex(8));
    let now = now_ms();
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "INSERT INTO lines (id, chapter_id, title, side, start_fen, moves, move_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&line_id)
    .bind(chapter_id)
    .bind(&title)
    .bind(&side)
    .bind(&start_fen)
    .bind(serde_json::to_string(&moves).unwrap_or_else(|_| "[]".into()))
    .bind(moves.len() as i64)
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO cards (id, user_id, line_id, phase, due_at) VALUES (?, ?, ?, 'learning', ?)")
        .bind(&card_id)
        .bind(&user.id)
        .bind(&line_id)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Named { id: line_id, title })
}

pub async fn get_line(db: &SqlitePool, user: &User, line_id: &str) -> Result<LinePayload, AppError> {
    line_payload(db, user, line_id).await
}

pub async fn update_line(
    db: &SqlitePool,
    user: &User,
    line_id: &str,
    expected_updated_at: i64,
    title: Option<&str>,
    side: Option<&str>,
    start_fen: Option<&str>,
    moves: Option<Vec<MoveIn>>,
) -> Result<LinePayload, AppError> {
    let existing = owned_line(db, user, line_id).await?;
    let title = match title {
        Some(value) => {
            let title = clean_text(Some(value), 100, false)?;
            if title.is_empty() { existing.title } else { title }
        }
        None => existing.title,
    };
    let side = normalize_side(side.unwrap_or(&existing.side))?;
    let start_fen = moves::normalize_fen(Some(start_fen.unwrap_or(&existing.start_fen)))?;
    let moves = if let Some(moves) = moves {
        moves::normalize_moves(&start_fen, &moves)?
    } else {
        serde_json::from_str(&existing.moves).map_err(|_| AppError::new(500, "This line has invalid move data"))?
    };
    let moves_json = serde_json::to_string(&moves).map_err(|_| AppError::new(500, "Could not save moves"))?;
    let updated = sqlx::query(
        "UPDATE lines SET title = ?, side = ?, start_fen = ?, moves = ?, move_count = ?, updated_at = MAX(?, updated_at + 1) WHERE id = ? AND updated_at = ?",
    )
    .bind(&title)
    .bind(&side)
    .bind(&start_fen)
    .bind(moves_json)
    .bind(moves.len() as i64)
    .bind(now_ms())
    .bind(line_id)
    .bind(expected_updated_at)
    .execute(db)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(AppError::new(409, "This line changed in another tab. Reload and try again."));
    }
    line_payload(db, user, line_id).await
}

pub async fn delete_line(db: &SqlitePool, user: &User, line_id: &str) -> Result<(), AppError> {
    owned_line(db, user, line_id).await?;
    sqlx::query("DELETE FROM lines WHERE id = ?")
        .bind(line_id)
        .execute(db)
        .await?;
    Ok(())
}

pub async fn home(db: &SqlitePool, user: &User) -> Result<HomeData, AppError> {
    let now = now_ms();
    let due = sqlx::query_as::<_, HomeLine>(
        "SELECT cd.line_id, cd.due_at, l.title, l.side, l.move_count,
                c.id AS chapter_id, c.title AS chapter_title, s.id AS study_id, s.title AS study_title
         FROM cards cd JOIN lines l ON l.id = cd.line_id JOIN chapters c ON c.id = l.chapter_id
         JOIN studies s ON s.id = c.study_id
         WHERE cd.user_id = ? AND cd.phase = 'quiz' AND cd.due_at <= ?
         ORDER BY cd.due_at LIMIT 100",
    )
    .bind(&user.id)
    .bind(now)
    .fetch_all(db)
    .await?;
    let new_lines = sqlx::query_as::<_, HomeLine>(
        "SELECT cd.line_id, NULL AS due_at, l.title, l.side, l.move_count,
                c.id AS chapter_id, c.title AS chapter_title, s.id AS study_id, s.title AS study_title
         FROM cards cd JOIN lines l ON l.id = cd.line_id JOIN chapters c ON c.id = l.chapter_id
         JOIN studies s ON s.id = c.study_id
         WHERE cd.user_id = ? AND cd.phase = 'learning'
         ORDER BY s.sort_order, c.sort_order, l.created_at LIMIT 100",
    )
    .bind(&user.id)
    .fetch_all(db)
    .await?;
    let due_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM cards WHERE user_id = ? AND phase = 'quiz' AND due_at <= ?",
    )
    .bind(&user.id)
    .bind(now)
    .fetch_one(db)
    .await?;
    let learning: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM cards WHERE user_id = ? AND phase = 'learning'",
    )
    .bind(&user.id)
    .fetch_one(db)
    .await?;
    let studies: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM studies WHERE user_id = ?")
        .bind(&user.id)
        .fetch_one(db)
        .await?;
    Ok(HomeData {
        due,
        new_lines,
        counts: HomeCounts { due: due_count, learning, studies },
    })
}

pub async fn review(
    db: &SqlitePool,
    user: &User,
    line_id: &str,
    rating: &str,
) -> Result<serde_json::Value, AppError> {
    let rating_value = fsrs::rating_value(rating).ok_or_else(|| AppError::new(400, "Choose a rating"))?;
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query_as::<_, CardRow>("SELECT * FROM cards WHERE line_id = ? AND user_id = ?")
        .bind(line_id)
        .bind(&user.id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::new(404, "Card not found"))?;
    let now = now_ms();
    let (next, log) = fsrs::rate(fsrs_from_row(&row), rating_value, now)
        .map_err(|_| AppError::new(400, "Choose a rating"))?;
    sqlx::query(
        "UPDATE cards SET phase = 'quiz', state = ?, stability = ?, difficulty = ?, due_at = ?,
         last_review_at = ?, reps = ?, lapses = ?, learning_steps = ?, scheduled_days = ?, last_rating = ?
         WHERE id = ?",
    )
    .bind(next.state)
    .bind(next.stability)
    .bind(next.difficulty)
    .bind(next.due_at)
    .bind(next.last_review_at)
    .bind(next.reps)
    .bind(next.lapses)
    .bind(next.learning_steps)
    .bind(next.scheduled_days)
    .bind(next.last_rating)
    .bind(&row.id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO reviews (user_id, card_id, rating, reviewed_at, elapsed_days, scheduled_days, state)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&user.id)
    .bind(&row.id)
    .bind(log.rating)
    .bind(now)
    .bind(log.elapsed_days)
    .bind(log.scheduled_days)
    .bind(log.state)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let previews = fsrs::previews(Some(next), now);
    Ok(json!({
        "ok": true,
        "card": { "phase": "quiz", "dueAt": next.due_at, "state": next.state },
        "previews": previews,
    }))
}

async fn line_payload(db: &SqlitePool, user: &User, line_id: &str) -> Result<LinePayload, AppError> {
    let row = owned_line(db, user, line_id).await?;
    let card = sqlx::query_as::<_, CardRow>("SELECT * FROM cards WHERE line_id = ? AND user_id = ?")
        .bind(line_id)
        .bind(&user.id)
        .fetch_optional(db)
        .await?;
    let moves = serde_json::from_str(&row.moves).map_err(|_| AppError::new(500, "This line has invalid move data"))?;
    let scheduled = card.as_ref().and_then(fsrs_from_row);
    Ok(LinePayload {
        line: LineDto {
            id: row.id,
            chapter_id: row.chapter_id.clone(),
            title: row.title,
            side: row.side,
            start_fen: row.start_fen,
            move_count: row.move_count,
            updated_at: row.updated_at,
            moves,
        },
        chapter: Named { id: row.chapter_id, title: row.chapter_title },
        study: Named { id: row.study_id, title: row.study_title },
        previews: fsrs::previews(scheduled, now_ms()),
        card: card.map(|card| CardDto {
            phase: card.phase,
            due_at: card.due_at,
            state: card.state,
            reps: card.reps,
            lapses: card.lapses,
        }),
    })
}

fn fsrs_from_row(row: &CardRow) -> Option<FsrsCard> {
    if row.phase == "learning" || row.last_review_at.is_none() || row.stability.unwrap_or(0.0) < 0.001 {
        return None;
    }
    Some(FsrsCard {
        state: row.state,
        stability: row.stability.unwrap_or(0.0),
        difficulty: row.difficulty.unwrap_or(0.0),
        due_at: row.due_at.unwrap_or(0),
        last_review_at: row.last_review_at.unwrap_or(0),
        reps: row.reps,
        lapses: row.lapses,
        learning_steps: row.learning_steps,
        scheduled_days: row.scheduled_days,
        last_rating: row.last_rating.unwrap_or(0),
    })
}

async fn owned_study(db: &SqlitePool, user: &User, study_id: &str) -> Result<StudyInfo, AppError> {
    sqlx::query_as::<_, StudyInfo>(
        "SELECT id, title, description, created_at FROM studies WHERE id = ? AND user_id = ?",
    )
    .bind(study_id)
    .bind(&user.id)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| AppError::new(404, "Study not found"))
}

async fn owned_chapter(db: &SqlitePool, user: &User, chapter_id: &str) -> Result<(), AppError> {
    let found: Option<(String,)> = sqlx::query_as(
        "SELECT c.id FROM chapters c JOIN studies s ON s.id = c.study_id WHERE c.id = ? AND s.user_id = ?",
    )
    .bind(chapter_id)
    .bind(&user.id)
    .fetch_optional(db)
    .await?;
    if found.is_none() {
        return Err(AppError::new(404, "Chapter not found"));
    }
    Ok(())
}

async fn owned_line(db: &SqlitePool, user: &User, line_id: &str) -> Result<LineRow, AppError> {
    sqlx::query_as::<_, LineRow>(
        "SELECT l.id, l.chapter_id, l.title, l.side, l.start_fen, l.moves, l.move_count,
                l.created_at, l.updated_at, c.title AS chapter_title, s.id AS study_id, s.title AS study_title
         FROM lines l
         JOIN chapters c ON c.id = l.chapter_id
         JOIN studies s ON s.id = c.study_id
         WHERE l.id = ? AND s.user_id = ?",
    )
    .bind(line_id)
    .bind(&user.id)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| AppError::new(404, "Line not found"))
}

fn normalize_side(value: &str) -> Result<String, AppError> {
    if value == "white" || value == "black" {
        Ok(value.to_string())
    } else if value.is_empty() {
        Ok("white".into())
    } else {
        Err(AppError::new(400, "Choose a training side"))
    }
}

#[derive(sqlx::FromRow)]
struct ChapterRow {
    id: String,
    title: String,
    sort_order: i64,
}

#[derive(sqlx::FromRow)]
struct LineRow {
    id: String,
    chapter_id: String,
    title: String,
    side: String,
    start_fen: String,
    moves: String,
    move_count: i64,
    #[allow(dead_code)]
    created_at: i64,
    updated_at: i64,
    chapter_title: String,
    study_id: String,
    study_title: String,
}

#[derive(sqlx::FromRow)]
struct CardRow {
    id: String,
    #[allow(dead_code)]
    user_id: String,
    #[allow(dead_code)]
    line_id: String,
    phase: String,
    state: i64,
    stability: Option<f64>,
    difficulty: Option<f64>,
    due_at: Option<i64>,
    last_review_at: Option<i64>,
    reps: i64,
    lapses: i64,
    learning_steps: i64,
    scheduled_days: i64,
    last_rating: Option<i64>,
}

impl HomeLine {
    pub fn due_label(&self) -> String {
        fsrs::fmt_due(self.due_at, now_ms())
    }
}

impl LineSummary {
    pub fn learning(&self) -> bool {
        self.phase.as_deref() == Some("learning")
    }

    pub fn due_label(&self) -> String {
        if self.learning() {
            return "New".into();
        }
        if self.due_at.is_some_and(|due| due <= now_ms()) {
            return "Due now".into();
        }
        fsrs::fmt_due(self.due_at, now_ms())
    }

    pub fn due_class(&self) -> &'static str {
        if self.learning() {
            "status status-new"
        } else if self.due_at.is_some_and(|due| due <= now_ms()) {
            "status status-due"
        } else {
            "status"
        }
    }
}
