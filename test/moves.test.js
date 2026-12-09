import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../src/util.js';
import { normalizeFen, normalizeMoves, START_FEN } from '../src/moves.js';

test('a legal line is normalised to uci and san with comments', () => {
  const moves = normalizeMoves(START_FEN, [
    { uci: 'e2e4', comment: '  King pawn  ' },
    { uci: 'e7e5' },
    { uci: 'g1f3', comment: 'Develops with tempo' },
  ]);
  assert.deepEqual(
    moves.map((move) => move.san),
    ['e4', 'e5', 'Nf3'],
  );
  assert.equal(moves[0].comment, 'King pawn');
  assert.equal(moves[1].comment, '');
});

test('promotions are preserved', () => {
  const fen = '8/P7/8/8/8/8/8/K6k w - - 0 1';
  const moves = normalizeMoves(fen, [{ uci: 'a7a8q' }]);
  assert.equal(moves[0].uci, 'a7a8q');
  assert.equal(moves[0].san, 'a8=Q+');
});

test('illegal moves are rejected', () => {
  assert.throws(() => normalizeMoves(START_FEN, [{ uci: 'e2e5' }]), HttpError);
  assert.throws(() => normalizeMoves(START_FEN, [{ uci: 'nonsense' }]), HttpError);
});

test('invalid FEN is rejected and empty input defaults to the start position', () => {
  assert.equal(normalizeFen(''), START_FEN);
  assert.throws(() => normalizeFen('not a fen'), HttpError);
});

test('move payload shape and comment limits are enforced', () => {
  assert.throws(() => normalizeMoves(START_FEN, 'not a list'), HttpError);
  assert.throws(() => normalizeMoves(START_FEN, [null]), HttpError);
  assert.throws(() => normalizeMoves(START_FEN, [{ uci: 'e2e4', comment: 42 }]), HttpError);
  assert.throws(() => normalizeMoves(START_FEN, [{ uci: 'e2e4', comment: 'x'.repeat(2001) }]), HttpError);
  assert.throws(() => normalizeMoves(START_FEN, Array.from({ length: 301 }, () => ({ uci: 'e2e4' }))), HttpError);
  assert.throws(() => normalizeFen(42), HttpError);
  assert.throws(() => normalizeFen('x'.repeat(121)), HttpError);
});
