import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePgn } from '../public/js/pgn.js';

test('parses PGN moves and per-move comments', () => {
  const line = parsePgn('1. e4 {King pawn.} c5 2. Nf3 Nc6');
  assert.equal(line.moves.length, 4);
  assert.deepEqual(
    line.moves.map((move) => move.uci),
    ['e2e4', 'c7c5', 'g1f3', 'b8c6'],
  );
  assert.equal(line.moves[0].comment, 'King pawn.');
  assert.equal(line.moves[1].comment, '');
});

test('honours a FEN header and rejects illegal PGN', () => {
  const line = parsePgn('[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]\n\n1. e4 Kd7');
  assert.equal(line.startFen, '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1');
  assert.deepEqual(
    line.moves.map((move) => move.uci),
    ['e2e4', 'e8d7'],
  );
  assert.throws(() => parsePgn('1. e4 e5 2. e4'));
});
