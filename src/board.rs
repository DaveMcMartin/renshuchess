use shakmaty::fen::Fen;
use shakmaty::san::SanPlus;
use shakmaty::uci::UciMove;
use shakmaty::{CastlingMode, Chess, Color, EnPassantMode, Move, Piece, Position, Role, Square};

use crate::moves::{replay, MoveRec};

#[derive(Clone, Debug)]
pub struct BoardOpts {
    pub white_at_bottom: bool,
    pub interactive: bool,
    pub selected: Option<String>,
    pub last_from: Option<String>,
    pub last_to: Option<String>,
    pub arrow_from: Option<String>,
    pub arrow_to: Option<String>,
    pub promo: bool,
    pub wrong: Option<String>,
}

impl Default for BoardOpts {
    fn default() -> Self {
        Self {
            white_at_bottom: true,
            interactive: false,
            selected: None,
            last_from: None,
            last_to: None,
            arrow_from: None,
            arrow_to: None,
            promo: false,
            wrong: None,
        }
    }
}

#[derive(Clone, Debug)]
pub enum Click {
    Select(String),
    Promo { from: String, to: String },
    Played(MoveRec),
    Ignore,
}

pub fn render(pos: &Chess, opts: &BoardOpts) -> String {
    let ranks: Vec<char> = if opts.white_at_bottom {
        (b'1'..=b'8').rev().map(|rank| rank as char).collect()
    } else {
        (b'1'..=b'8').map(|rank| rank as char).collect()
    };
    let files: Vec<char> = if opts.white_at_bottom {
        (b'a'..=b'h').map(|file| file as char).collect()
    } else {
        (b'a'..=b'h').rev().map(|file| file as char).collect()
    };
    let left = files[0];
    let bottom = *ranks.last().unwrap_or(&'1');
    let turn = pos.turn();
    let check = pos.is_check().then(|| pos.board().king_of(turn)).flatten();
    let selected_targets = opts.selected.as_deref().map(|from| targets(pos, from)).unwrap_or_default();
    let fen = Fen::from_position(pos, EnPassantMode::Legal).to_string();
    let white_bottom = u8::from(opts.white_at_bottom);
    let last_from = opts.last_from.as_deref().unwrap_or("");
    let last_to = opts.last_to.as_deref().unwrap_or("");
    let mut html = if opts.interactive {
        format!(
            r#"<div class="board is-interactive" data-fen="{fen}" data-white-bottom="{white_bottom}" data-last-from="{last_from}" data-last-to="{last_to}" role="group" aria-label="Chess board">"#
        )
    } else {
        format!(
            r#"<div class="board is-decorative" data-fen="{fen}" data-white-bottom="{white_bottom}" data-last-from="{last_from}" data-last-to="{last_to}" aria-hidden="true">"#
        )
    };
    for rank in &ranks {
        for file in &files {
            let name = format!("{file}{rank}");
            let sq = Square::from_ascii(name.as_bytes()).ok();
            let piece = sq.and_then(|sq| pos.board().piece_at(sq));
            let file_index = (*file as u8 - b'a') as i32;
            let light = (file_index + (*rank as u8 - b'0') as i32) % 2 == 0;
            let selected = opts.selected.as_deref() == Some(name.as_str());
            let target = selected_targets.iter().any(|target| target == &name);
            let capture = target && piece.is_some();
            let last = opts.last_from.as_deref() == Some(name.as_str()) || opts.last_to.as_deref() == Some(name.as_str());
            let is_check = check.is_some_and(|king| square_name(king) == name);
            let wrong = opts.wrong.as_deref() == Some(name.as_str());
            let own = piece.is_some_and(|piece| piece.color == turn);
            let square_targets = if opts.interactive && own { targets(pos, &name).join(" ") } else { String::new() };
            let mut class = String::from("sq ");
            class.push_str(if light { "is-light" } else { "is-dark" });
            if selected {
                class.push_str(" is-selected");
            }
            if opts.interactive && own {
                class.push_str(" is-movable");
            }
            if capture {
                class.push_str(" is-capture");
            } else if target {
                class.push_str(" is-target");
            }
            if last {
                class.push_str(" is-last");
            }
            if is_check {
                class.push_str(" is-check");
            }
            if wrong {
                class.push_str(" is-wrong");
            }
            let label = match piece {
                Some(piece) => format!("{name}, {} {}", color_name(piece.color), role_name(piece.role)),
                None => format!("{name}, empty"),
            };
            if opts.interactive {
                html.push_str(&format!(
                    r#"<button type="submit" class="{class}" data-square="{name}" data-targets="{square_targets}" name="square" value="{name}" aria-label="{label}">"#
                ));
            } else {
                html.push_str(&format!(r#"<div class="{class}" data-square="{name}">"#));
            }
            if let Some(piece) = piece {
                html.push_str(&format!(
                    r#"<img class="piece" src="/pieces/{}.svg" alt="" draggable="false" />"#,
                    piece_file(piece)
                ));
            }
            if *file == left {
                html.push_str(&format!(r#"<span class="coord coord-rank" aria-hidden="true">{rank}</span>"#));
            }
            if *rank == bottom {
                html.push_str(&format!(r#"<span class="coord coord-file" aria-hidden="true">{file}</span>"#));
            }
            html.push_str(if opts.interactive { "</button>" } else { "</div>" });
        }
    }
    if let (Some(from), Some(to)) = (opts.arrow_from.as_deref(), opts.arrow_to.as_deref()) {
        let knight = Square::from_ascii(from.as_bytes())
            .ok()
            .and_then(|sq| pos.board().piece_at(sq))
            .is_some_and(|piece| piece.role == Role::Knight);
        html.push_str(&arrow_svg(from, to, opts.white_at_bottom, knight));
    }
    if opts.promo {
        let color = if turn == Color::White { 'w' } else { 'b' };
        html.push_str(r#"<div class="promo" role="group" aria-label="Choose promotion piece">"#);
        for (role, name) in [('q', "queen"), ('r', "rook"), ('b', "bishop"), ('n', "knight")] {
            let letter = role.to_ascii_uppercase();
            html.push_str(&format!(
                r#"<button type="submit" class="promo-btn" name="promotion" value="{role}" aria-label="Promote to {name}"><img src="/pieces/{color}{letter}.svg" alt="" /></button>"#
            ));
        }
        html.push_str("</div>");
    }
    html.push_str("</div>");
    html
}

pub fn click(pos: &Chess, from: Option<&str>, square: &str, promotion: Option<&str>) -> Click {
    if let (Some(from), Some(promo)) = (from.filter(|value| !value.is_empty()), promotion.filter(|value| !value.is_empty())) {
        if let Some(mov) = find_move(pos, from, square, Some(promo)) {
            return Click::Played(record(pos, mov));
        }
    }
    let Some(sq) = Square::from_ascii(square.as_bytes()).ok() else {
        return Click::Ignore;
    };
    if let Some(from) = from.filter(|value| !value.is_empty()) {
        let moves = legal_between(pos, from, square);
        return match moves.len() {
            0 if own_piece(pos, sq) => Click::Select(square.to_string()),
            0 => Click::Ignore,
            1 if moves[0].promotion().is_some() => Click::Promo { from: from.to_string(), to: square.to_string() },
            1 => Click::Played(record(pos, moves[0])),
            _ => Click::Promo { from: from.to_string(), to: square.to_string() },
        };
    }
    if own_piece(pos, sq) {
        Click::Select(square.to_string())
    } else {
        Click::Ignore
    }
}

pub fn play_uci(pos: &Chess, uci: &str) -> Option<MoveRec> {
    let uci = uci.parse::<UciMove>().ok()?;
    let mov = uci.to_move(pos).ok()?;
    Some(record(pos, mov))
}

pub fn san_line(fen: &str, moves: &[String]) -> Vec<String> {
    let mut pos = match parsed(fen) {
        Some(pos) => pos,
        None => return Vec::new(),
    };
    let mut out = Vec::new();
    for value in moves {
        let Ok(uci) = value.parse::<UciMove>() else { break };
        let Ok(mov) = uci.to_move(&pos) else { break };
        out.push(SanPlus::from_move(pos.clone(), mov).to_string());
        pos.play_unchecked(mov);
    }
    out
}

pub fn position(start_fen: &str, moves: &[MoveRec], ply: usize) -> Option<Chess> {
    replay(start_fen, moves, ply).ok()
}

pub fn decorative(fen: &str, white_at_bottom: bool) -> String {
    let pos = parsed(fen).unwrap_or_else(|| parsed(crate::moves::START_FEN).expect("start position"));
    render(&pos, &BoardOpts { white_at_bottom, ..BoardOpts::default() })
}

pub fn is_user(pos: &Chess, side: &str) -> bool {
    pos.turn() == if side == "black" { Color::Black } else { Color::White }
}

pub fn skip_to_user(start_fen: &str, moves: &[MoveRec], ply: usize, side: &str) -> usize {
    let mut ply = ply.min(moves.len());
    while ply < moves.len() {
        let Some(pos) = position(start_fen, moves, ply) else { break };
        if is_user(&pos, side) { break; }
        ply += 1;
    }
    ply
}

pub fn ply_label(start_fen: &str, ply: usize) -> String {
    let mut parts = start_fen.split_whitespace();
    let _board = parts.next();
    let start_black = parts.next() == Some("b");
    let full: i32 = parts.nth(3).and_then(|part| part.parse().ok()).unwrap_or(1);
    let number = full + ((ply + usize::from(start_black)) / 2) as i32;
    if (ply % 2 == 0) ^ start_black { format!("{number}.") } else { format!("{number}…") }
}

fn parsed(fen: &str) -> Option<Chess> {
    fen.parse::<Fen>().ok().and_then(|fen| fen.into_position(CastlingMode::Standard).ok())
}

pub fn legal_sans(pos: &Chess) -> String {
    let map: std::collections::BTreeMap<String, String> = pos
        .legal_moves()
        .into_iter()
        .map(|mov| {
            let rec = record(pos, mov);
            (rec.uci, rec.san)
        })
        .collect();
    serde_json::to_string(&map).unwrap_or_else(|_| "{}".into())
}

fn targets(pos: &Chess, from: &str) -> Vec<String> {
    legal_from(pos, from).into_iter().map(|mov| square_name(mov.to())).collect()
}

fn legal_from(pos: &Chess, from: &str) -> Vec<Move> {
    let Some(from) = Square::from_ascii(from.as_bytes()).ok() else {
        return Vec::new();
    };
    pos.legal_moves().into_iter().filter(|mov| mov.from() == Some(from)).collect()
}

fn legal_between(pos: &Chess, from: &str, to: &str) -> Vec<Move> {
    let Some(to) = Square::from_ascii(to.as_bytes()).ok() else {
        return Vec::new();
    };
    legal_from(pos, from).into_iter().filter(|mov| mov.to() == to).collect()
}

fn find_move(pos: &Chess, from: &str, to: &str, promotion: Option<&str>) -> Option<Move> {
    legal_between(pos, from, to).into_iter().find(|mov| {
        promotion.map(|promo| mov.promotion().is_some_and(|role| role_char(role) == promo.chars().next().unwrap_or('q'))).unwrap_or(true)
    })
}

fn record(pos: &Chess, mov: Move) -> MoveRec {
    MoveRec {
        uci: UciMove::from_standard(mov).to_string(),
        san: SanPlus::from_move(pos.clone(), mov).to_string(),
        comment: String::new(),
    }
}

fn own_piece(pos: &Chess, sq: Square) -> bool {
    pos.board().piece_at(sq).is_some_and(|piece| piece.color == pos.turn())
}

fn square_name(sq: Square) -> String {
    format!("{}{}", sq.file().char(), sq.rank().char())
}

fn piece_file(piece: Piece) -> String {
    let color = if piece.color == Color::White { 'w' } else { 'b' };
    format!("{color}{}", role_char(piece.role).to_ascii_uppercase())
}

fn role_char(role: Role) -> char {
    match role {
        Role::Pawn => 'p',
        Role::Knight => 'n',
        Role::Bishop => 'b',
        Role::Rook => 'r',
        Role::Queen => 'q',
        Role::King => 'k',
    }
}

fn role_name(role: Role) -> &'static str {
    match role {
        Role::Pawn => "pawn",
        Role::Knight => "knight",
        Role::Bishop => "bishop",
        Role::Rook => "rook",
        Role::Queen => "queen",
        Role::King => "king",
    }
}

fn color_name(color: Color) -> &'static str {
    if color == Color::White { "white" } else { "black" }
}

fn arrow_svg(from: &str, to: &str, white: bool, knight: bool) -> String {
    let (x1, y1) = point(from, white);
    let (x2, y2) = point(to, white);
    let dx = x2 - x1;
    let dy = y2 - y1;
    let (d, ux, uy) = if knight && dx.abs() >= dy.abs() {
        let uy = dy.signum();
        (format!("M {x1} {y1} L {x2} {y1} L {x2} {}", y2 - uy * 0.42), 0.0, uy)
    } else if knight {
        let ux = dx.signum();
        (format!("M {x1} {y1} L {x1} {y2} L {} {y2}", x2 - ux * 0.42), ux, 0.0)
    } else {
        let len = (dx * dx + dy * dy).sqrt().max(0.001);
        let ux = dx / len;
        let uy = dy / len;
        (format!("M {x1} {y1} L {} {}", x2 - ux * 0.42, y2 - uy * 0.42), ux, uy)
    };
    let angle = uy.atan2(ux).to_degrees();
    format!(
        r#"<svg class="board-arrows" viewBox="0 0 8 8" aria-hidden="true"><path class="arrow-outline" d="{d}" pathLength="1" /><path class="arrow-shaft" d="{d}" pathLength="1" /><polygon class="arrow-head" points="-0.44,-0.2 0,0 -0.44,0.2" transform="translate({x2} {y2}) rotate({angle})" /></svg>"#
    )
}

fn point(square: &str, white: bool) -> (f64, f64) {
    let bytes = square.as_bytes();
    if bytes.len() < 2 {
        return (0.5, 0.5);
    }
    let file = (bytes[0] - b'a') as f64;
    let rank = (bytes[1] - b'0') as f64;
    if white {
        (file + 0.5, 8.0 - rank + 0.5)
    } else {
        (7.0 - file + 0.5, rank - 0.5)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use shakmaty::fen::Fen;
    use shakmaty::CastlingMode;

    fn start() -> Chess {
        Fen::from_ascii(b"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
            .unwrap()
            .into_position(CastlingMode::Standard)
            .unwrap()
    }

    #[test]
    fn start_board_has_pieces_and_a_click_plays_e4() {
        let html = render(&start(), &BoardOpts { interactive: true, ..BoardOpts::default() });
        assert!(html.contains("/pieces/wP.svg"));
        assert!(html.contains(r#"value="e2""#));
        let Click::Select(from) = click(&start(), None, "e2", None) else { panic!("select") };
        let Click::Played(mov) = click(&start(), Some(&from), "e4", None) else { panic!("play") };
        assert_eq!(mov.uci, "e2e4");
        assert_eq!(mov.san, "e4");
    }

    #[test]
    fn promotion_waits_for_a_piece() {
        let pos: Chess = Fen::from_ascii(b"8/4P3/8/8/8/8/8/4K2k w - - 0 1")
            .unwrap()
            .into_position(CastlingMode::Standard)
            .unwrap();
        let Click::Promo { to, .. } = click(&pos, Some("e7"), "e8", None) else { panic!("promo") };
        assert_eq!(to, "e8");
        let Click::Played(mov) = click(&pos, Some("e7"), "e8", Some("q")) else { panic!("queen") };
        assert_eq!(mov.uci, "e7e8q");
    }

    #[test]
    fn interactive_board_exposes_targets_and_sans_for_the_client() {
        let pos = start();
        let html = render(&pos, &BoardOpts { interactive: true, ..BoardOpts::default() });
        assert!(html.contains("data-fen=\"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1\""));
        assert!(html.contains("data-square=\"e2\" data-targets=\"e3 e4\""));
        assert!(html.contains("data-white-bottom=\"1\""));
        let sans = legal_sans(&pos);
        assert!(sans.contains("\"e2e4\":\"e4\""));
        assert!(sans.contains("\"g1f3\":\"Nf3\""));
        assert_eq!(
            san_line("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", &["e2e4".into(), "e7e5".into(), "g1f3".into()]),
            vec!["e4", "e5", "Nf3"]
        );
    }
}
