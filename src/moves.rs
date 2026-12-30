use std::collections::HashMap;
use std::io::Cursor;
use std::ops::ControlFlow;

use pgn_reader::{RawComment, Reader, SanPlus, Skip, Visitor};
use serde::{Deserialize, Serialize};
use shakmaty::fen::Fen;
use shakmaty::uci::UciMove;
use shakmaty::{CastlingMode, Chess, EnPassantMode, Move, Position};

use crate::error::AppError;
use crate::util::clean_text;

pub const START_FEN: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
pub const MAX_PLIES: usize = 300;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MoveRec {
    pub uci: String,
    pub san: String,
    pub comment: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct MoveIn {
    pub uci: String,
    #[serde(default)]
    pub comment: Option<String>,
}

pub fn replay(start_fen: &str, moves: &[MoveRec], ply: usize) -> Result<Chess, AppError> {
    let mut pos = position_from_fen(start_fen)?;
    for mov in moves.iter().take(ply) {
        let uci = mov.uci.parse::<UciMove>().map_err(|_| AppError::new(400, "This line has an invalid move."))?;
        let played = uci.to_move(&pos).map_err(|_| AppError::new(400, "This line has an invalid move."))?;
        pos.play_unchecked(played);
    }
    Ok(pos)
}

pub fn normalize_fen(value: Option<&str>) -> Result<String, AppError> {
    let value = value.unwrap_or("").trim();
    if value.is_empty() {
        return Ok(START_FEN.to_string());
    }
    if value.len() > 120 {
        return Err(AppError::new(400, "Invalid starting position"));
    }
    position_from_fen(value).map(|pos| canonical_fen(&pos))
}

pub fn normalize_moves(start_fen: &str, raw: &[MoveIn]) -> Result<Vec<MoveRec>, AppError> {
    if raw.len() > MAX_PLIES {
        return Err(AppError::new(400, "This line is too long"));
    }
    let mut pos = position_from_fen(start_fen)?;
    let mut moves = Vec::with_capacity(raw.len());
    for raw_move in raw {
        if !is_uci(&raw_move.uci) {
            return Err(AppError::new(400, format!("Invalid move at ply {}", moves.len() + 1)));
        }
        let uci = raw_move.uci.parse::<UciMove>().map_err(|_| {
            AppError::new(400, format!("Invalid move at ply {}", moves.len() + 1))
        })?;
        let mov = uci.to_move(&pos).map_err(|_| {
            AppError::new(400, format!("Illegal move at ply {}", moves.len() + 1))
        })?;
        let san = san_text(&pos, mov);
        let played = UciMove::from_standard(mov).to_string();
        pos.play_unchecked(mov);
        moves.push(MoveRec {
            uci: played,
            san,
            comment: clean_text(raw_move.comment.as_deref(), 2000, false)?,
        });
    }
    Ok(moves)
}

pub struct ImportedPgn {
    pub start_fen: String,
    pub opening: String,
    pub moves: Vec<MoveRec>,
}

pub fn parse_pgn(pgn: &str, fallback_fen: &str) -> Result<ImportedPgn, AppError> {
    let mut visitor = PgnVisitor {
        fallback_fen: fallback_fen.to_string(),
        headers: HashMap::new(),
        pos: position_from_fen(if fallback_fen.is_empty() { START_FEN } else { fallback_fen })
            .unwrap_or_else(|_| position_from_fen(START_FEN).expect("start fen")),
        moves: Vec::new(),
        error: None,
    };
    let mut reader = Reader::new(Cursor::new(pgn.trim().as_bytes()));
    if reader.read_game(&mut visitor).is_err() {
        return Err(AppError::new(400, "That PGN could not be read."));
    }
    if let Some(error) = visitor.error.take() {
        return Err(error);
    }
    match reader.has_more() {
        Ok(true) => {
            return Err(AppError::new(
                400,
                "The PGN contains multiple games; import only one game at a time.",
            ));
        }
        Ok(false) => {}
        Err(_) => return Err(AppError::new(400, "That PGN could not be read.")),
    }
    if visitor.moves.is_empty() {
        return Err(AppError::new(400, "The PGN has no moves."));
    }
    if visitor.moves.len() > MAX_PLIES {
        return Err(AppError::new(400, "The PGN is longer than 300 plies."));
    }
    let start_fen = visitor
        .headers
        .get("FEN")
        .map(String::as_str)
        .filter(|fen| !fen.is_empty())
        .unwrap_or(if fallback_fen.is_empty() { START_FEN } else { fallback_fen });
    let start_fen = normalize_fen(Some(start_fen))?;
    let moves = normalize_moves(
        &start_fen,
        &visitor
            .moves
            .iter()
            .map(|mov| MoveIn {
                uci: mov.uci.clone(),
                comment: Some(mov.comment.clone()),
            })
            .collect::<Vec<_>>(),
    )?;
    Ok(ImportedPgn {
        opening: visitor.headers.get("Opening").cloned().unwrap_or_default(),
        start_fen,
        moves,
    })
}

struct PgnVisitor {
    fallback_fen: String,
    headers: HashMap<String, String>,
    pos: Chess,
    moves: Vec<MoveRec>,
    error: Option<AppError>,
}

impl Visitor for PgnVisitor {
    type Tags = HashMap<String, String>;
    type Movetext = ();
    type Output = ();

    fn begin_tags(&mut self) -> ControlFlow<Self::Output, Self::Tags> {
        ControlFlow::Continue(HashMap::new())
    }

    fn tag(
        &mut self,
        tags: &mut Self::Tags,
        name: &[u8],
        value: pgn_reader::RawTag<'_>,
    ) -> ControlFlow<Self::Output> {
        tags.insert(
            String::from_utf8_lossy(name).into_owned(),
            value.decode_utf8_lossy().into_owned(),
        );
        ControlFlow::Continue(())
    }

    fn begin_movetext(&mut self, tags: Self::Tags) -> ControlFlow<Self::Output, Self::Movetext> {
        let fen = tags
            .get("FEN")
            .map(String::as_str)
            .filter(|fen| !fen.is_empty())
            .unwrap_or(if self.fallback_fen.is_empty() {
                START_FEN
            } else {
                &self.fallback_fen
            });
        match position_from_fen(fen) {
            Ok(pos) => self.pos = pos,
            Err(_) => self.error = Some(AppError::new(400, "That PGN could not be read.")),
        }
        self.headers = tags;
        ControlFlow::Continue(())
    }

    fn san(&mut self, _movetext: &mut Self::Movetext, san_plus: SanPlus) -> ControlFlow<Self::Output> {
        if self.error.is_some() {
            return ControlFlow::Break(());
        }
        let Ok(mov) = san_plus.san.to_move(&self.pos) else {
            self.error = Some(AppError::new(400, "That PGN could not be read."));
            return ControlFlow::Break(());
        };
        let uci = UciMove::from_standard(mov).to_string();
        let san = san_plus.to_string();
        self.pos.play_unchecked(mov);
        self.moves.push(MoveRec { uci, san, comment: String::new() });
        ControlFlow::Continue(())
    }

    fn comment(
        &mut self,
        _movetext: &mut Self::Movetext,
        comment: RawComment<'_>,
    ) -> ControlFlow<Self::Output> {
        if let Some(last) = self.moves.last_mut() {
            let text = String::from_utf8_lossy(comment.as_bytes()).trim().to_string();
            if !text.is_empty() {
                if !last.comment.is_empty() {
                    last.comment.push(' ');
                }
                last.comment.push_str(&text);
            }
        }
        ControlFlow::Continue(())
    }

    fn begin_variation(
        &mut self,
        _movetext: &mut Self::Movetext,
    ) -> ControlFlow<Self::Output, Skip> {
        self.error = Some(AppError::new(
            400,
            "PGN variations are not supported; remove variations and their comments before importing.",
        ));
        ControlFlow::Break(())
    }

    fn end_game(&mut self, _movetext: Self::Movetext) -> Self::Output {}
}

fn position_from_fen(fen: &str) -> Result<Chess, AppError> {
    let parsed = fen
        .parse::<Fen>()
        .map_err(|_| AppError::new(400, "Invalid starting position"))?;
    parsed
        .into_position(CastlingMode::Standard)
        .map_err(|_| AppError::new(400, "Invalid starting position"))
}

fn canonical_fen(pos: &Chess) -> String {
    Fen::from_position(pos, EnPassantMode::Legal).to_string()
}

fn is_uci(value: &str) -> bool {
    let bytes = value.as_bytes();
    let ok = bytes.len() == 4 || bytes.len() == 5;
    ok && bytes[0].is_ascii_lowercase()
        && bytes[0] >= b'a'
        && bytes[0] <= b'h'
        && bytes[1].is_ascii_digit()
        && (b'1'..=b'8').contains(&bytes[1])
        && bytes[2].is_ascii_lowercase()
        && (b'a'..=b'h').contains(&bytes[2])
        && bytes[3].is_ascii_digit()
        && (b'1'..=b'8').contains(&bytes[3])
        && (bytes.len() == 4 || matches!(bytes[4], b'q' | b'r' | b'b' | b'n'))
}

fn san_text(pos: &Chess, mov: Move) -> String {
    SanPlus::from_move(pos.clone(), mov).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legal_line_is_normalised() {
        let moves = normalize_moves(
            START_FEN,
            &[
                MoveIn { uci: "e2e4".into(), comment: Some("  King pawn  ".into()) },
                MoveIn { uci: "e7e5".into(), comment: None },
                MoveIn { uci: "g1f3".into(), comment: Some("Develops with tempo".into()) },
            ],
        )
        .unwrap();
        assert_eq!(moves.iter().map(|mov| mov.san.as_str()).collect::<Vec<_>>(), ["e4", "e5", "Nf3"]);
        assert_eq!(moves[0].comment, "King pawn");
    }

    #[test]
    fn promotion_is_preserved() {
        let moves = normalize_moves(
            "8/P7/8/8/8/8/8/K6k w - - 0 1",
            &[MoveIn { uci: "a7a8q".into(), comment: None }],
        )
        .unwrap();
        assert_eq!(moves[0].uci, "a7a8q");
        assert_eq!(moves[0].san, "a8=Q+");
    }

    #[test]
    fn pgn_comments_follow_the_move() {
        let imported = parse_pgn("1. e4 {King pawn.} c5 2. Nf3 Nc6", "").unwrap();
        assert_eq!(imported.moves[0].uci, "e2e4");
        assert_eq!(imported.moves[0].comment, "King pawn.");
        assert_eq!(imported.moves.len(), 4);
    }

    #[test]
    fn pgn_rejects_additional_games() {
        let error = parse_pgn(
            "[Event \"First\"]\n\n1. e4 e5 *\n\n[Event \"Second\"]\n\n1. d4 d5 *",
            "",
        )
        .err()
        .expect("multiple games should be rejected");
        assert_eq!(error.status, 400);
        assert!(error.message.contains("multiple games"));
    }

    #[test]
    fn pgn_rejects_variations_and_their_comments() {
        let error = parse_pgn("1. e4 {Main line} (1. c4 {Variation note}) e5 *", "")
            .err()
            .expect("variations should be rejected");
        assert_eq!(error.status, 400);
        assert!(error.message.contains("variations are not supported"));
    }
}
