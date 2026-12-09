import { Chess, validateFen } from 'chess.js';
import { HttpError, cleanText } from './util.js';

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
export const MAX_PLIES = 300;

export function normalizeFen(value) {
  if (value == null || value === '') return START_FEN;
  if (typeof value !== 'string' || value.length > 120) throw new HttpError(400, 'Invalid starting position');
  const check = validateFen(value);
  if (!check.ok) throw new HttpError(400, 'Invalid starting position');
  return value;
}

export function normalizeMoves(startFen, rawMoves) {
  if (!Array.isArray(rawMoves)) throw new HttpError(400, 'Moves must be a list');
  if (rawMoves.length > MAX_PLIES) throw new HttpError(400, 'This line is too long');
  const chess = new Chess(startFen);
  const moves = [];

  for (const raw of rawMoves) {
    if (!raw || typeof raw.uci !== 'string' || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(raw.uci)) {
      throw new HttpError(400, `Invalid move at ply ${moves.length + 1}`);
    }
    let move;
    try {
      move = chess.move({
        from: raw.uci.slice(0, 2),
        to: raw.uci.slice(2, 4),
        promotion: raw.uci.length > 4 ? raw.uci[4] : undefined,
      });
    } catch {
      move = null;
    }
    if (!move) throw new HttpError(400, `Illegal move at ply ${moves.length + 1}`);
    moves.push({
      uci: `${move.from}${move.to}${move.promotion || ''}`,
      san: move.san,
      comment: cleanText(raw.comment, 2000),
    });
  }
  return moves;
}
