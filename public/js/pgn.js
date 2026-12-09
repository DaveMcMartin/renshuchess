import { Chess } from './vendor/chess.js';

// Returns the normalised start FEN, UCI moves, and per-move {comments}.
export function parsePgn(pgn, fallbackFen = '') {
  const source = new Chess();
  source.loadPgn(String(pgn || '').trim());
  const headers = source.getHeaders();
  const startFen = new Chess(headers.FEN || fallbackFen || undefined).fen();
  const start = new Chess(startFen);
  const comments = new Map(source.getComments().map(({ fen, comment }) => [fen, comment]));
  const moves = source.history({ verbose: true }).map((move) => {
    start.move({ from: move.from, to: move.to, promotion: move.promotion });
    return {
      uci: `${move.from}${move.to}${move.promotion || ''}`,
      comment: comments.get(start.fen()) || '',
    };
  });
  return { startFen, headers, moves };
}
