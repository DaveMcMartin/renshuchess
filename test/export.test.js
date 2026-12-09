import assert from 'node:assert/strict';
import test from 'node:test';
import { csv, pgnForLine, safeName } from '../src/account.js';
import { START_FEN } from '../src/moves.js';

test('csv quotes cells and starts with a UTF-8 BOM', () => {
  const value = csv(['a', 'b'], [['x', 'say "hi", ok']]);
  assert.equal(value, '\uFEFF"a","b"\r\n"x","say ""hi"", ok"\r\n');
});

test('csv neutralises spreadsheet formulas in text cells but keeps numbers numeric', () => {
  const value = csv(['text', 'number'], [['=2+2', -5], ['@cmd', 3]]);
  assert.match(value, /"'=2\+2","-5"/);
  assert.match(value, /"'@cmd","3"/);
});

test('pgnForLine exports headers, move numbers, and notes', () => {
  const pgn = pgnForLine(
    {
      start_fen: START_FEN,
      side: 'white',
      created_at: Date.UTC(2026, 11, 9),
      moves: JSON.stringify([
        { uci: 'g1f3', san: 'Nf3', comment: 'Develop the knight.' },
        { uci: 'd7d5', san: 'd5', comment: '' },
      ]),
    },
    'Study',
    'Chapter',
  );
  assert.match(pgn, /\[Event "Study \/ Chapter"\]/);
  assert.match(pgn, /\[White "You"\]/);
  assert.doesNotMatch(pgn, /\[FEN /);
  assert.match(pgn, /1\. Nf3 \{Develop the knight\.\} d5 \*/);
});

test('pgnForLine handles a black-to-move starting position and strips braces from notes', () => {
  const fen = '4k3/8/8/8/8/8/8/4K3 b - - 5 12';
  const pgn = pgnForLine(
    {
      start_fen: fen,
      side: 'black',
      created_at: Date.UTC(2026, 11, 9),
      moves: JSON.stringify([{ uci: 'e8d7', san: 'Kd7', comment: '{not a comment}' }]),
    },
    'Study',
    'Chapter',
  );
  assert.match(pgn, /\[SetUp "1"\]/);
  assert.match(pgn, /\[FEN "4k3\/8\/8\/8\/8\/8\/8\/4K3 b - - 5 12"\]/);
  assert.match(pgn, /\[Black "You"\]/);
  assert.match(pgn, /12\.\.\. Kd7 \{not a comment\} \*/);
});

test('safeName removes path separators and falls back for empty titles', () => {
  assert.equal(safeName('A/B: C?', 'Fallback'), 'A-B- C-');
  assert.equal(safeName('..', 'Fallback'), 'Fallback');
});
