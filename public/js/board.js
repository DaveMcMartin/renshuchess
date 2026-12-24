import { Chess } from './vendor/chess.js';

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const PIECE_LETTER = { p: 'P', n: 'N', b: 'B', r: 'R', q: 'Q', k: 'K' };
const PIECE_NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

function pieceSrc(color, type) {
  return `/pieces/${color === 'w' ? 'w' : 'b'}${PIECE_LETTER[type]}.svg`;
}

function reducedMotion() {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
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
  let drag = null;
  let suppressClick = false;
  let skipAnimation = null;
  let snapping = false;

  const boardEl = document.createElement('div');
  boardEl.className = 'board';
  boardEl.classList.toggle('is-interactive', state.interactive);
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

  function slidePiece(from, to) {
    const fromEl = boardEl.querySelector(`[data-square="${from}"]`);
    const toEl = boardEl.querySelector(`[data-square="${to}"]`);
    const piece = toEl?.querySelector('.piece');
    if (!fromEl || !toEl || !piece) return;
    const start = fromEl.getBoundingClientRect();
    const end = toEl.getBoundingClientRect();
    const dx = start.left - end.left;
    const dy = start.top - end.top;
    if (!dx && !dy) return;
    piece.animate?.(
      [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }],
      { duration: 180, easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)' },
    );
  }

  function animateMove(lastMove, castle) {
    if (reducedMotion()) {
      skipAnimation = null;
      return;
    }
    if (skipAnimation && lastMove && skipAnimation.from === lastMove.from && skipAnimation.to === lastMove.to) {
      skipAnimation = null;
      return;
    }
    skipAnimation = null;
    if (lastMove) slidePiece(lastMove.from, lastMove.to);
    if (castle) slidePiece(castle.from, castle.to);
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
          state.interactive && piece && piece.color === state.chess.turn() ? 'is-movable' : '',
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
    render();
    state.onMove?.({ from, to, promotion: promotion || null });
  }

  function squareAt(clientX, clientY) {
    const rect = boardEl.getBoundingClientRect();
    if (clientX < rect.left || clientX >= rect.right || clientY < rect.top || clientY >= rect.bottom) return null;
    const col = Math.min(7, Math.max(0, Math.floor(((clientX - rect.left) / rect.width) * 8)));
    const row = Math.min(7, Math.max(0, Math.floor(((clientY - rect.top) / rect.height) * 8)));
    const file = state.orientation === 'white' ? FILES[col] : FILES[7 - col];
    const rank = state.orientation === 'white' ? 8 - row : row + 1;
    return `${file}${rank}`;
  }

  function positionGhost(clientX, clientY) {
    if (!drag?.ghost) return;
    const { size, grabX, grabY } = drag;
    const rect = boardEl.getBoundingClientRect();
    const x = clientX - rect.left - grabX - size / 2;
    const y = clientY - rect.top - grabY - size / 2;
    drag.ghost.style.transform = `translate(${x}px, ${y}px)`;
  }

  function updateHover(clientX, clientY) {
    const square = squareAt(clientX, clientY);
    if (square === drag.hover) return;
    boardEl.querySelector('.sq.is-drag-over')?.classList.remove('is-drag-over');
    drag.hover = square;
    if (square && state.legal.some((move) => move.to === square)) {
      boardEl.querySelector(`[data-square="${square}"]`)?.classList.add('is-drag-over');
    }
  }

  function startDrag(clientX, clientY) {
    drag.active = true;
    boardEl.classList.add('is-dragging');
    try {
      boardEl.setPointerCapture(drag.pointerId);
    } catch {
      // Pointer capture is best-effort; bubbling still works without it.
    }
    select(drag.from);

    const ghost = document.createElement('div');
    ghost.className = 'drag-piece';
    ghost.style.width = `${drag.size}px`;
    ghost.style.height = `${drag.size}px`;
    const img = document.createElement('img');
    img.src = pieceSrc(drag.color, drag.type);
    img.alt = '';
    img.draggable = false;
    ghost.append(img);
    boardEl.append(ghost);
    drag.ghost = ghost;
    positionGhost(clientX, clientY);
    boardEl.querySelector(`[data-square="${drag.from}"] .piece`)?.classList.add('is-drag-source');
  }

  function removeGhost(current) {
    current.ghost?.remove();
    boardEl.classList.remove('is-dragging');
    boardEl.querySelector('.sq.is-drag-over')?.classList.remove('is-drag-over');
    boardEl.querySelector('.piece.is-drag-source')?.classList.remove('is-drag-source');
  }

  function snapGhost(current, square, done) {
    if (!current.ghost) {
      done();
      return;
    }
    const size = boardEl.getBoundingClientRect().width / 8;
    const [x, y] = point(square);
    const transform = `translate(${x * size - size / 2}px, ${y * size - size / 2}px)`;
    if (reducedMotion()) {
      current.ghost.style.transform = transform;
      done();
      return;
    }
    current.ghost.style.transition = 'transform 90ms ease-out';
    current.ghost.style.transform = transform;
    const timer = setTimeout(() => {
      timers.delete(timer);
      done();
    }, 95);
    timers.add(timer);
  }

  boardEl.addEventListener('pointerdown', (event) => {
    suppressClick = false;
    if (!state.interactive || state.promo || drag || snapping) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const squareEl = event.target.closest('.sq');
    if (!squareEl) return;
    const from = squareEl.dataset.square;
    const piece = state.chess.get(from);
    if (!piece || piece.color !== state.chess.turn()) return;

    const boardRect = boardEl.getBoundingClientRect();
    const pieceRect = squareEl.querySelector('.piece')?.getBoundingClientRect();
    drag = {
      from,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      threshold: event.pointerType === 'touch' ? 8 : 4,
      size: boardRect.width / 8,
      grabX: pieceRect ? event.clientX - (pieceRect.left + pieceRect.width / 2) : 0,
      grabY: pieceRect ? event.clientY - (pieceRect.top + pieceRect.height / 2) : 0,
      color: piece.color,
      type: piece.type,
      active: false,
      ghost: null,
      hover: null,
    };
  });

  boardEl.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.active) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < drag.threshold) return;
      startDrag(event.clientX, event.clientY);
    }
    event.preventDefault();
    positionGhost(event.clientX, event.clientY);
    updateHover(event.clientX, event.clientY);
  });

  boardEl.addEventListener('pointerup', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.active) {
      drag = null;
      return;
    }
    event.preventDefault();
    suppressClick = true;
    const clickTimer = setTimeout(() => {
      suppressClick = false;
      timers.delete(clickTimer);
    }, 0);
    timers.add(clickTimer);
    const current = drag;
    drag = null;
    try {
      boardEl.releasePointerCapture(event.pointerId);
    } catch {
      // The pointer may already be released.
    }

    const to = squareAt(event.clientX, event.clientY);
    const target = to ? state.legal.find((move) => move.to === to) : null;
    snapping = true;
    if (!target) {
      snapGhost(current, current.from, () => {
        snapping = false;
        removeGhost(current);
        if (to !== current.from) clearSelection();
      });
      return;
    }
    snapGhost(current, to, () => {
      snapping = false;
      removeGhost(current);
      if (target.promotion) {
        state.selected = null;
        state.legal = [];
        state.promo = { from: current.from, to };
        render();
        return;
      }
      skipAnimation = { from: current.from, to };
      const timer = setTimeout(() => {
        skipAnimation = null;
        timers.delete(timer);
      }, 700);
      timers.add(timer);
      attempt(current.from, to, null);
    });
  });

  boardEl.addEventListener('pointercancel', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const current = drag;
    drag = null;
    snapping = false;
    removeGhost(current);
    clearSelection();
  });

  function releaseOutside(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const current = drag;
    drag = null;
    if (current.active) {
      removeGhost(current);
      clearSelection();
    }
  }
  window.addEventListener('pointerup', releaseOutside);
  window.addEventListener('pointercancel', releaseOutside);

  boardEl.addEventListener('click', (event) => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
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
      const lastMove = 'lastMove' in extra ? extra.lastMove : state.lastMove;
      let castle = null;
      if (lastMove?.from && lastMove?.to) {
        const mover = state.chess.get(lastMove.from);
        const delta = FILES.indexOf(lastMove.to[0]) - FILES.indexOf(lastMove.from[0]);
        if (mover?.type === 'k' && Math.abs(delta) === 2) {
          const rank = lastMove.from[1];
          castle =
            delta > 0
              ? { from: `h${rank}`, to: `f${rank}` }
              : { from: `a${rank}`, to: `d${rank}` };
        }
      }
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
      if (extra.animate !== false && lastMove) animateMove(lastMove, castle);
    },
    setArrow(from, to) {
      state.arrow = from && to ? { from, to } : null;
      renderArrow();
    },
    setInteractive(value) {
      state.interactive = value;
      boardEl.classList.toggle('is-interactive', value);
      if (!value) {
        drag = null;
        snapping = false;
        suppressClick = false;
        state.selected = null;
        state.legal = [];
        state.promo = null;
        render();
        return;
      }
      // Update cursors without re-rendering, so a running move animation survives.
      for (const squareEl of boardEl.querySelectorAll('.sq')) {
        const piece = state.chess.get(squareEl.dataset.square);
        squareEl.classList.toggle(
          'is-movable',
          !!piece && piece.color === state.chess.turn(),
        );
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
      window.removeEventListener('pointerup', releaseOutside);
      window.removeEventListener('pointercancel', releaseOutside);
      drag = null;
      container.replaceChildren();
    },
  };
}
