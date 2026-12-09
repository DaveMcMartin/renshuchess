import { Chess } from './vendor/chess.js';

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const PIECE_LETTER = { p: 'P', n: 'N', b: 'B', r: 'R', q: 'Q', k: 'K' };
const PIECE_NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

function pieceSrc(color, type) {
  return `/pieces/${color === 'w' ? 'w' : 'b'}${PIECE_LETTER[type]}.svg`;
}

export function createBoard(container, options = {}) {
  const state = {
    chess: new Chess(options.fen || undefined),
    orientation: options.orientation || 'white',
    interactive: options.interactive || false,
    decorative: options.decorative || false,
    onMove: options.onMove || null,
    selected: null,
    legal: [],
    lastMove: options.lastMove || null,
    flashSquare: null,
    promo: null,
    arrow: null,
  };
  const timers = new Set();

  const boardEl = document.createElement('div');
  boardEl.className = 'board';
  if (state.decorative) {
    boardEl.setAttribute('aria-hidden', 'true');
    boardEl.classList.add('is-decorative');
  } else {
    boardEl.setAttribute('role', 'group');
    boardEl.setAttribute('aria-label', 'Chess board');
  }
  container.replaceChildren(boardEl);

  function point(square) {
    const file = FILES.indexOf(square[0]);
    const rank = Number(square[1]);
    if (state.orientation === 'white') return [file + 0.5, 8 - rank + 0.5];
    return [7 - file + 0.5, rank - 0.5];
  }

  function renderArrow() {
    boardEl.querySelector('.board-arrows')?.remove();
    if (!state.arrow) return;
    const { from, to } = state.arrow;
    const [x1, y1] = point(from);
    const [x2, y2] = point(to);
    const dx = x2 - x1;
    const dy = y2 - y1;
    let ux = dx;
    let uy = dy;
    let d;
    if (state.chess.get(from)?.type === 'n') {
      // Knights travel in an L: long leg first, then the short one.
      if (Math.abs(dx) >= Math.abs(dy)) {
        ux = 0;
        uy = Math.sign(dy);
        d = `M ${x1} ${y1} L ${x2} ${y1} L ${x2 - ux * 0.42} ${y2 - uy * 0.42}`;
      } else {
        ux = Math.sign(dx);
        uy = 0;
        d = `M ${x1} ${y1} L ${x1} ${y2} L ${x2 - ux * 0.42} ${y2 - uy * 0.42}`;
      }
    } else {
      const length = Math.hypot(dx, dy) || 1;
      ux = dx / length;
      uy = dy / length;
      d = `M ${x1} ${y1} L ${x2 - ux * 0.42} ${y2 - uy * 0.42}`;
    }
    const angle = (Math.atan2(uy, ux) * 180) / Math.PI;
    boardEl.insertAdjacentHTML(
      'beforeend',
      `<svg class="board-arrows" viewBox="0 0 8 8" aria-hidden="true">
        <path class="arrow-outline" d="${d}" pathLength="1" />
        <path class="arrow-shaft" d="${d}" pathLength="1" />
        <polygon class="arrow-head" points="-0.44,-0.2 0,0 -0.44,0.2" transform="translate(${x2} ${y2}) rotate(${angle})" />
      </svg>`,
    );
  }

  function render() {
    const white = state.orientation === 'white';
    const ranks = white ? [8, 7, 6, 5, 4, 3, 2, 1] : [1, 2, 3, 4, 5, 6, 7, 8];
    const files = white ? FILES : [...FILES].reverse();
    const bottomRank = white ? 1 : 8;
    const leftFile = white ? 'a' : 'h';

    let checkSquare = null;
    if (state.chess.isCheck()) {
      const turn = state.chess.turn();
      for (const rank of ranks) {
        for (const file of files) {
          const piece = state.chess.get(`${file}${rank}`);
          if (piece && piece.type === 'k' && piece.color === turn) checkSquare = `${file}${rank}`;
        }
      }
    }

    let html = '';
    for (const rank of ranks) {
      for (const file of files) {
        const square = `${file}${rank}`;
        const piece = state.chess.get(square);
        const isLight = (FILES.indexOf(file) + rank) % 2 === 0;
        const isSelected = state.selected === square;
        const target = state.legal.find((move) => move.to === square);
        const classes = [
          'sq',
          isLight ? 'is-light' : 'is-dark',
          isSelected ? 'is-selected' : '',
          target ? (piece ? 'is-capture' : 'is-target') : '',
          state.lastMove && (state.lastMove.from === square || state.lastMove.to === square) ? 'is-last' : '',
          checkSquare === square ? 'is-check' : '',
          state.flashSquare === square ? 'is-wrong' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const label = piece
          ? `${square}, ${piece.color === 'w' ? 'white' : 'black'} ${PIECE_NAME[piece.type]}`
          : `${square}, empty`;
        if (state.decorative) {
          html += `<div class="${classes}" data-square="${square}">`;
        } else {
          html += `<button type="button" class="${classes}" data-square="${square}" aria-label="${label}"${
            isSelected ? ' aria-pressed="true"' : ''
          }>`;
        }
        if (piece) {
          html += `<img class="piece" src="${pieceSrc(piece.color, piece.type)}" alt="" draggable="false" />`;
        }
        if (file === leftFile) html += `<span class="coord coord-rank" aria-hidden="true">${rank}</span>`;
        if (rank === bottomRank) html += `<span class="coord coord-file" aria-hidden="true">${file}</span>`;
        html += state.decorative ? '</div>' : '</button>';
      }
    }
    if (state.promo) {
      html += `<div class="promo" role="dialog" aria-label="Choose promotion piece">
        ${['q', 'r', 'b', 'n']
          .map(
            (type) =>
              `<button type="button" class="promo-btn" data-promo="${type}" aria-label="Promote to ${PIECE_NAME[type]}"><img src="${pieceSrc(
                state.chess.turn(),
                type,
              )}" alt="" /></button>`,
          )
          .join('')}
      </div>`;
    }
    boardEl.innerHTML = html;
    renderArrow();
  }

  function select(square) {
    const piece = state.chess.get(square);
    if (!state.interactive || !piece || piece.color !== state.chess.turn()) return;
    state.selected = square;
    state.legal = state.chess.moves({ square, verbose: true });
    render();
  }

  function clearSelection() {
    state.selected = null;
    state.legal = [];
    render();
  }

  function attempt(from, to, promotion) {
    state.promo = null;
    state.selected = null;
    state.legal = [];
    state.onMove?.({ from, to, promotion: promotion || null });
    render();
  }

  boardEl.addEventListener('click', (event) => {
    if (!state.interactive) return;
    const promoButton = event.target.closest('[data-promo]');
    if (promoButton && state.promo) {
      attempt(state.promo.from, state.promo.to, promoButton.dataset.promo);
      return;
    }
    if (state.promo) return;
    const squareEl = event.target.closest('.sq');
    if (!squareEl) return;
    const square = squareEl.dataset.square;
    const piece = state.chess.get(square);

    if (state.selected) {
      if (square === state.selected) {
        clearSelection();
        return;
      }
      const targets = state.legal.filter((move) => move.to === square);
      if (targets.length) {
        const promotion = targets.some((move) => move.promotion);
        if (promotion) {
          state.promo = { from: state.selected, to: square };
          render();
          return;
        }
        attempt(targets[0].from, targets[0].to, null);
        return;
      }
      if (piece && piece.color === state.chess.turn()) {
        select(square);
        return;
      }
      clearSelection();
      return;
    }
    if (piece && piece.color === state.chess.turn()) select(square);
  });

  render();

  return {
    setPosition(fen, extra = {}) {
      try {
        state.chess = new Chess(fen);
      } catch {
        return;
      }
      state.selected = null;
      state.legal = [];
      state.promo = null;
      state.arrow = null;
      if ('lastMove' in extra) state.lastMove = extra.lastMove;
      render();
    },
    setArrow(from, to) {
      state.arrow = from && to ? { from, to } : null;
      renderArrow();
    },
    setInteractive(value) {
      state.interactive = value;
      if (!value) {
        state.selected = null;
        state.legal = [];
        state.promo = null;
        render();
      }
    },
    setOrientation(value) {
      state.orientation = value;
      render();
    },
    setLastMove(lastMove) {
      state.lastMove = lastMove;
      render();
    },
    flash(square) {
      state.flashSquare = square;
      render();
      const timer = setTimeout(() => {
        state.flashSquare = null;
        timers.delete(timer);
        render();
      }, 500);
      timers.add(timer);
    },
    fen() {
      return state.chess.fen();
    },
    turn() {
      return state.chess.turn();
    },
    destroy() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      container.replaceChildren();
    },
  };
}
