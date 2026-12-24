import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  pretendToBeVisual: true,
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;

const SQUARE = 100;
const BOARD = SQUARE * 8;
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const CASTLE_FEN = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
const PROMOTION_FEN = '8/P7/8/8/8/8/8/K6k w - - 0 1';
let orientation = 'white';
const animations = [];

window.Element.prototype.setPointerCapture = function () {};
window.Element.prototype.releasePointerCapture = function () {};
window.Element.prototype.animate = function (keyframes, options) {
  animations.push({ target: this, keyframes, options });
  return { finished: Promise.resolve(), cancel() {} };
};

function rect(x, y, width, height) {
  return { x, y, left: x, top: y, right: x + width, bottom: y + height, width, height };
}

window.Element.prototype.getBoundingClientRect = function () {
  if (this.classList?.contains('board')) return rect(0, 0, BOARD, BOARD);
  if (this.classList?.contains('piece') && this.parentElement?.dataset?.square) {
    const square = this.parentElement.getBoundingClientRect();
    return rect(square.left + 6, square.top + 6, square.width - 12, square.height - 12);
  }
  const square = this.dataset?.square;
  if (!square) return rect(0, 0, 0, 0);
  const file = 'abcdefgh'.indexOf(square[0]);
  const rank = Number(square[1]);
  const col = orientation === 'white' ? file : 7 - file;
  const row = orientation === 'white' ? 8 - rank : rank - 1;
  return rect(col * SQUARE, row * SQUARE, SQUARE, SQUARE);
};

const { createBoard } = await import('../public/js/board.js');
const { Chess } = await import('../public/js/vendor/chess.js');

function makeBoard(options = {}) {
  orientation = options.orientation || 'white';
  document.body.innerHTML = '<div id="root"></div>';
  const root = document.querySelector('#root');
  const moves = [];
  let board;
  board = createBoard(root, {
    fen: options.fen || START_FEN,
    interactive: options.interactive ?? true,
    orientation,
    onMove: (move) => {
      moves.push(move);
      options.onMove?.(move, board);
    },
  });
  animations.length = 0;
  return { board, moves, el: root.querySelector('.board') };
}

function pointer(type, x, y, extra = {}) {
  return new window.PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    clientX: x,
    clientY: y,
    ...extra,
  });
}

function center(el, square) {
  const box = el.querySelector(`[data-square="${square}"]`).getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

function down(el, square, extra) {
  const point = center(el, square);
  el.querySelector(`[data-square="${square}"]`).dispatchEvent(pointer('pointerdown', point.x, point.y, extra));
}

function move(el, square, extra) {
  const point = center(el, square);
  el.dispatchEvent(pointer('pointermove', point.x, point.y, extra));
}

function up(el, square, extra) {
  const point = center(el, square);
  el.dispatchEvent(pointer('pointerup', point.x, point.y, extra));
}

function click(el, square) {
  el.querySelector(`[data-square="${square}"]`).click();
}

const wait = (ms = 130) => new Promise((resolve) => setTimeout(resolve, ms));

test('dragging shows a floating piece and emits the move', async (t) => {
  const { board, moves, el } = makeBoard();
  t.after(() => board.destroy());

  down(el, 'e2');
  move(el, 'e4');
  const ghost = el.querySelector('.drag-piece');
  assert.ok(ghost);
  assert.equal(ghost.querySelector('img').getAttribute('src'), '/pieces/wP.svg');
  assert.equal(ghost.style.width, '100px');
  assert.ok(el.querySelector('[data-square="e2"] .piece').classList.contains('is-drag-source'));
  assert.ok(el.querySelector('[data-square="e4"]').classList.contains('is-target'));

  up(el, 'e4');
  await wait();
  assert.deepEqual(moves, [{ from: 'e2', to: 'e4', promotion: null }]);
  assert.equal(el.querySelector('.drag-piece'), null);
});

test('an invalid drag returns the piece and clears the selection', async (t) => {
  const { board, moves, el } = makeBoard();
  t.after(() => board.destroy());

  down(el, 'e2');
  move(el, 'e5');
  up(el, 'e5');
  await wait();

  assert.deepEqual(moves, []);
  assert.equal(el.querySelector('.is-selected'), null);
  const piece = el.querySelector('[data-square="e2"] .piece');
  assert.ok(piece);
  assert.equal(piece.classList.contains('is-drag-source'), false);
});

test('dropping a piece back on its own square keeps it visible and selected', async (t) => {
  const { board, moves, el } = makeBoard();
  t.after(() => board.destroy());

  const start = center(el, 'e2');
  down(el, 'e2');
  el.dispatchEvent(pointer('pointermove', start.x + 10, start.y));
  up(el, 'e2');
  await wait();

  const piece = el.querySelector('[data-square="e2"] .piece');
  assert.ok(piece);
  assert.equal(piece.classList.contains('is-drag-source'), false);
  assert.equal(el.querySelector('.drag-piece'), null);
  assert.ok(el.querySelector('[data-square="e2"]').classList.contains('is-selected'));
  assert.deepEqual(moves, []);
});

test('click-to-move still works after adding drag support', (t) => {
  const { board, moves, el } = makeBoard();
  t.after(() => board.destroy());

  click(el, 'e2');
  assert.ok(el.querySelector('[data-square="e2"]').classList.contains('is-selected'));
  click(el, 'e4');
  assert.deepEqual(moves, [{ from: 'e2', to: 'e4', promotion: null }]);
});

test('dragging to the last rank opens the promotion picker', async (t) => {
  const { board, moves, el } = makeBoard({ fen: PROMOTION_FEN });
  t.after(() => board.destroy());

  down(el, 'a7');
  move(el, 'a8');
  up(el, 'a8');
  await wait();

  assert.ok(el.querySelector('.promo'));
  el.querySelector('[data-promo="q"]').click();
  assert.deepEqual(moves, [{ from: 'a7', to: 'a8', promotion: 'q' }]);
});

test('drag targets follow the board orientation', async (t) => {
  const { board, moves, el } = makeBoard({ orientation: 'black' });
  t.after(() => board.destroy());

  down(el, 'e2');
  move(el, 'e4');
  up(el, 'e4');
  await wait();

  assert.deepEqual(moves, [{ from: 'e2', to: 'e4', promotion: null }]);
});

test('a normal position update animates the moved piece', (t) => {
  const { board } = makeBoard({ interactive: false });
  t.after(() => board.destroy());

  const chess = new Chess(START_FEN);
  chess.move({ from: 'e2', to: 'e4' });
  board.setPosition(chess.fen(), { lastMove: { from: 'e2', to: 'e4' } });

  assert.equal(animations.length, 1);
  assert.equal(animations[0].target.parentElement.dataset.square, 'e4');
  assert.equal(animations[0].options.duration, 180);
  assert.equal(animations[0].keyframes[0].transform, 'translate(0px, 200px)');
});

test('castling animates both the king and the rook', (t) => {
  const { board } = makeBoard({ fen: CASTLE_FEN, interactive: false });
  t.after(() => board.destroy());

  const chess = new Chess(CASTLE_FEN);
  chess.move({ from: 'e1', to: 'g1' });
  board.setPosition(chess.fen(), { lastMove: { from: 'e1', to: 'g1' } });

  assert.deepEqual(
    animations.map((animation) => animation.target.parentElement.dataset.square).sort(),
    ['f1', 'g1'],
  );
});

test('a dragged move does not replay its slide after the drop', async (t) => {
  let applied = false;
  const { board, moves, el } = makeBoard({
    onMove: (move, activeBoard) => {
      const chess = new Chess(START_FEN);
      chess.move({ from: move.from, to: move.to, promotion: move.promotion || undefined });
      activeBoard.setPosition(chess.fen(), { lastMove: { from: move.from, to: move.to } });
      applied = true;
    },
  });
  t.after(() => board.destroy());

  down(el, 'e2');
  move(el, 'e4');
  up(el, 'e4');
  await wait();

  assert.equal(applied, true);
  assert.equal(moves.length, 1);
  assert.equal(animations.length, 0);
});
