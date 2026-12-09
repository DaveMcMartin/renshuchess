import { Chess } from '../vendor/chess.js';
import { api } from '../api.js';
import { createBoard } from '../board.js';
import { requireUser } from '../session.js';
import { Engine } from '../engine.js';
import { playMoveSound } from '../sound.js';
import {
  bindHeader,
  confirmDialog,
  esc,
  icon,
  setBusy,
  toast,
} from '../ui.js';

function endPosition(startFen, moves) {
  const chess = new Chess(startFen);
  for (const move of moves) {
    chess.move({
      from: move.uci.slice(0, 2),
      to: move.uci.slice(2, 4),
      promotion: move.uci.length > 4 ? move.uci[4] : undefined,
    });
  }
  return chess;
}

function moveNumbers(startFen, count) {
  let [, turn = 'w', , , , fullmove = '1'] = startFen.split(' ');
  let number = Number(fullmove) || 1;
  const labels = [];
  for (let i = 0; i < count; i++) {
    labels.push(turn === 'w' ? `${number}.` : `${number}…`);
    if (turn === 'b') number += 1;
    turn = turn === 'w' ? 'b' : 'w';
  }
  return labels;
}

async function main() {
  const root = document;
  const lineId = new URLSearchParams(location.search).get('id');
  if (!lineId) {
    location.assign('/studies.html');
    return;
  }
  const me = await requireUser();
  let data;
  try {
    data = await api.get(`/api/lines/${lineId}`);
  } catch (error) {
    if (error.status === 404) {
      location.assign('/studies.html');
      return;
    }
    throw error;
  }

  const state = {
    title: data.line.title,
    side: data.line.side,
    startFen: data.line.startFen,
    moves: data.line.moves.map((move) => ({ ...move })),
    selectedPly: data.line.moves.length ? data.line.moves.length - 1 : -1,
    orientation: data.line.side,
    dirty: false,
    saving: false,
  };
  let board;
  let engine = null;
  let engineOn = false;
  let analysisTimer = null;
  let analysisId = 0;

  document.title = `${state.title} — Edit — Renshuchess`;
  document.querySelector('#study-link').href = `/study.html?id=${encodeURIComponent(data.study.id)}`;
  document.querySelector('#study-link-title').textContent = data.study.title;
  document.querySelector('#chapter-title').textContent = data.chapter.title;
  document.querySelector('#line-title').value = state.title;
  document.querySelector('#side-select').value = state.side;
  document.querySelector('#fen-input').value = state.startFen;
  document.querySelector('#line-status').textContent = data.card?.phase === 'quiz' ? 'In review' : 'New line';
  document.querySelector('#move-count').textContent = `${state.moves.length} plies`;
  document.querySelector('#undo-move').disabled = state.moves.length === 0;
  bindHeader(me);

  const titleInput = root.querySelector('#line-title');
  const sideSelect = root.querySelector('#side-select');
  const fenInput = root.querySelector('#fen-input');
  const moveList = root.querySelector('#move-list');
  const commentBox = root.querySelector('#comment-box');
  const commentInput = root.querySelector('#comment-input');
  const commentMove = root.querySelector('#comment-move');
  const saveState = root.querySelector('#save-state');
  const saveButton = root.querySelector('#save-line');
  const enginePanel = root.querySelector('#engine-panel');
  const engineToggle = root.querySelector('#engine-toggle');
  const enginePvs = root.querySelector('#engine-pvs');
  const evalBar = root.querySelector('#eval-bar');
  const evalFill = root.querySelector('#eval-fill');
  let currentPvs = [];

  function markDirty() {
    state.dirty = true;
    saveState.textContent = 'Unsaved changes';
    saveState.classList.add('is-dirty');
    saveButton.disabled = false;
  }

  function markSaved() {
    state.dirty = false;
    saveState.textContent = 'All changes saved';
    saveState.classList.remove('is-dirty');
    saveButton.disabled = true;
  }

  function renderMoves() {
    const labels = moveNumbers(state.startFen, state.moves.length);
    if (!state.moves.length) {
      moveList.innerHTML = `<div class="move-empty">No moves yet. Play your first move on the board.</div>`;
    } else {
      moveList.innerHTML = state.moves
        .map(
          (move, index) => `<button class="move-item${index === state.selectedPly ? ' is-selected' : ''}${
            move.comment ? ' has-note' : ''
          }" type="button" data-ply="${index}">
            <span class="move-no">${labels[index]}</span><span class="move-san">${esc(move.san)}</span>
          </button>`,
        )
        .join('');
    }
    root.querySelector('#move-count').textContent = `${state.moves.length} plies`;
    root.querySelector('#undo-move').disabled = state.moves.length === 0;

    if (state.selectedPly >= 0 && state.moves[state.selectedPly]) {
      commentBox.hidden = false;
      commentMove.textContent = state.moves[state.selectedPly].san;
      commentInput.value = state.moves[state.selectedPly].comment || '';
    } else {
      commentBox.hidden = true;
      commentInput.value = '';
    }
  }

  function resetBoard() {
    const end = endPosition(state.startFen, state.moves);
    board.setPosition(end.fen(), {
      lastMove: state.moves.length
        ? {
            from: state.moves[state.moves.length - 1].uci.slice(0, 2),
            to: state.moves[state.moves.length - 1].uci.slice(2, 4),
          }
        : null,
      animate: false,
    });
  }

  function applyMove({ from, to, promotion }) {
    const current = endPosition(state.startFen, state.moves);
    let applied;
    try {
      applied = current.move({ from, to, promotion: promotion || undefined });
    } catch {
      return;
    }
    if (!applied) return;
    state.moves.push({
      uci: `${applied.from}${applied.to}${applied.promotion || ''}`,
      san: applied.san,
      comment: '',
    });
    state.selectedPly = state.moves.length - 1;
    board.setPosition(current.fen(), { lastMove: { from: applied.from, to: applied.to } });
    playMoveSound(applied.san);
    markDirty();
    renderMoves();
    scheduleAnalysis();
  }

  function scheduleAnalysis() {
    if (!engineOn) return;
    currentPvs = [];
    enginePvs.innerHTML = '<div class="engine-line">Thinking…</div>';
    clearTimeout(analysisTimer);
    analysisTimer = setTimeout(runAnalysis, 320);
  }

  function pvMoves(fen, pv) {
    const probe = new Chess(fen);
    const moves = [];
    for (const uci of pv.slice(0, 10)) {
      try {
        const move = probe.move({
          from: uci.slice(0, 2),
          to: uci.slice(2, 4),
          promotion: uci[4] || undefined,
        });
        moves.push({
          uci: `${move.from}${move.to}${move.promotion || ''}`,
          san: move.san,
        });
      } catch {
        break;
      }
    }
    return moves;
  }

  function whiteScore(line, turn) {
    const sign = turn === 'b' ? -1 : 1;
    if (line.mate !== null && line.mate !== undefined) return { mate: line.mate * sign, cp: null };
    return { mate: null, cp: (line.scoreCp ?? 0) * sign };
  }

  function evalLabel(score) {
    if (score.mate !== null) return score.mate > 0 ? `M${score.mate}` : `-M${Math.abs(score.mate)}`;
    const pawns = score.cp / 100;
    return `${pawns > 0 ? '+' : ''}${pawns.toFixed(2)}`;
  }

  function renderAnalysis(fen, result) {
    const turn = fen.split(' ')[1] === 'b' ? 'b' : 'w';
    const lines = (result.lines?.length ? result.lines : [result]).filter((line) => line.pv?.length);
    currentPvs = lines
      .slice(0, 3)
      .map((line) => ({ ...line, moves: pvMoves(fen, line.pv) }))
      .filter((line) => line.moves.length);
    if (!currentPvs.length) {
      enginePvs.innerHTML = '<div class="engine-line">No move available in this position.</div>';
      evalBar.hidden = true;
      return;
    }
    const labels = moveNumbers(fen, Math.max(...currentPvs.map((line) => line.moves.length)));
    enginePvs.innerHTML = currentPvs
      .map(
        (line, index) => `<div class="engine-pv${index === 0 ? ' is-top' : ''}">
          <span class="engine-pv-eval">${evalLabel(whiteScore(line, turn))}</span>
          <div class="engine-pv-moves">${line.moves
            .map((move, step) => {
              const showNo = step === 0 || labels[step].endsWith('.');
              return `${showNo ? `<span class="pv-no">${labels[step]}</span>` : ''}<button type="button" class="pv-move" data-pv="${index}" data-step="${step}" title="Play to ${move.san}">${move.san}</button>`;
            })
            .join('')}</div>
        </div>`,
      )
      .join('');
    const top = whiteScore(currentPvs[0], turn);
    const percent = top.mate !== null ? (top.mate > 0 ? 100 : 0) : 100 / (1 + Math.exp(-0.00368208 * top.cp));
    evalFill.style.height = `${Math.min(100, Math.max(0, percent))}%`;
    evalBar.hidden = false;
  }

  async function runAnalysis() {
    if (!engineOn || !engine) return;
    const fen = board.fen();
    const id = ++analysisId;
    enginePvs.innerHTML = '<div class="engine-line">Thinking…</div>';
    const result = await engine.analyze(fen, 13);
    if (!engineOn || id !== analysisId || !result) return;
    renderAnalysis(fen, result);
  }

  board = createBoard(root.querySelector('#edit-board'), {
    fen: endPosition(state.startFen, state.moves).fen(),
    orientation: state.orientation,
    interactive: true,
    onMove: applyMove,
  });
  renderMoves();
  resetBoard();

  sideSelect.addEventListener('change', () => {
    state.side = sideSelect.value;
    state.orientation = sideSelect.value;
    board.setOrientation(state.orientation);
    markDirty();
  });

  titleInput.addEventListener('input', markDirty);

  root.querySelector('#flip-board').addEventListener('click', () => {
    state.orientation = state.orientation === 'white' ? 'black' : 'white';
    board.setOrientation(state.orientation);
  });

  root.querySelector('#undo-move').addEventListener('click', () => {
    if (!state.moves.length) return;
    state.moves.pop();
    state.selectedPly = state.moves.length - 1;
    resetBoard();
    renderMoves();
    markDirty();
    scheduleAnalysis();
  });

  moveList.addEventListener('click', (event) => {
    const item = event.target.closest('[data-ply]');
    if (!item) return;
    state.selectedPly = Number(item.dataset.ply);
    for (const button of moveList.querySelectorAll('.move-item')) {
      button.classList.toggle('is-selected', button === item);
    }
    const move = state.moves[state.selectedPly];
    commentBox.hidden = false;
    commentMove.textContent = move.san;
    commentInput.value = move.comment || '';
    commentInput.focus();
  });

  commentInput.addEventListener('input', () => {
    if (state.selectedPly < 0 || !state.moves[state.selectedPly]) return;
    state.moves[state.selectedPly].comment = commentInput.value;
    const item = moveList.querySelector(`[data-ply="${state.selectedPly}"]`);
    item?.classList.toggle('has-note', commentInput.value.trim().length > 0);
    markDirty();
  });

  root.querySelector('#truncate-move').addEventListener('click', async () => {
    if (state.selectedPly < 0) return;
    const move = state.moves[state.selectedPly];
    const ok = await confirmDialog({
      title: `Delete from ${move.san}?`,
      body: 'This move and every move after it will be removed. Move notes on the deleted moves go too.',
      confirmLabel: 'Delete moves',
      danger: true,
    });
    if (!ok) return;
    state.moves = state.moves.slice(0, state.selectedPly);
    state.selectedPly = state.moves.length - 1;
    resetBoard();
    renderMoves();
    markDirty();
    scheduleAnalysis();
  });

  root.querySelector('#apply-fen').addEventListener('click', async () => {
    const nextFen = fenInput.value.trim();
    let parsed;
    try {
      parsed = new Chess(nextFen);
    } catch {
      toast('That FEN is not valid', 'error');
      return;
    }
    if (nextFen === state.startFen) return;
    if (state.moves.length) {
      const ok = await confirmDialog({
        title: 'Replace the starting position?',
        body: 'All moves in this line will be cleared so they can be re-entered from the new position.',
        confirmLabel: 'Clear and apply',
        danger: true,
      });
      if (!ok) return;
    }
    state.startFen = parsed.fen();
    fenInput.value = state.startFen;
    state.moves = [];
    state.selectedPly = -1;
    resetBoard();
    renderMoves();
    markDirty();
  });

  engineToggle.addEventListener('click', async () => {
    if (!engineOn) {
      engineToggle.disabled = true;
      engineToggle.innerHTML = `${icon('cpu')} Starting…`;
      try {
        if (!engine) engine = new Engine();
        await engine.enable();
        engineOn = true;
        enginePanel.hidden = false;
        engineToggle.innerHTML = `${icon('cpu')} Engine on`;
        scheduleAnalysis();
      } catch {
        toast('The engine could not start', 'error');
        engineToggle.innerHTML = `${icon('cpu')} Engine off`;
        engine = null;
      } finally {
        engineToggle.disabled = false;
      }
    } else {
      engineOn = false;
      engine?.disable();
      engine = null;
      clearTimeout(analysisTimer);
      analysisId++;
      enginePanel.hidden = true;
      evalBar.hidden = true;
      currentPvs = [];
      engineToggle.innerHTML = `${icon('cpu')} Engine off`;
    }
  });

  enginePvs.addEventListener('click', (event) => {
    const button = event.target.closest('[data-pv][data-step]');
    if (!button) return;
    const line = currentPvs[Number(button.dataset.pv)];
    if (!line) return;
    for (const move of line.moves.slice(0, Number(button.dataset.step) + 1)) {
      applyMove({
        from: move.uci.slice(0, 2),
        to: move.uci.slice(2, 4),
        promotion: move.uci[4] || null,
      });
    }
  });

  root.querySelector('#delete-line').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Delete this line?',
      body: 'The moves, notes, and review history for this line will be deleted.',
      confirmLabel: 'Delete line',
      danger: true,
    });
    if (!ok) return;
    await api.del(`/api/lines/${lineId}`);
    location.assign(`/study.html?id=${encodeURIComponent(data.study.id)}`);
  });

  async function save() {
    if (state.saving) return;
    const title = titleInput.value.trim();
    if (!title) {
      toast('Give the line a title', 'error');
      titleInput.focus();
      return;
    }
    state.saving = true;
    setBusy(saveButton, true);
    try {
      const result = await api.put(`/api/lines/${lineId}`, {
        title,
        side: sideSelect.value,
        startFen: state.startFen,
        moves: state.moves.map((move) => ({ uci: move.uci, comment: move.comment })),
      });
      state.title = result.line.title;
      state.startFen = result.line.startFen;
      state.moves = result.line.moves.map((move) => ({ ...move }));
      state.selectedPly = state.moves.length ? state.moves.length - 1 : -1;
      fenInput.value = state.startFen;
      titleInput.value = state.title;
      document.title = `${state.title} — Edit — Renshuchess`;
      resetBoard();
      renderMoves();
      markSaved();
      toast('Line saved', 'success');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      state.saving = false;
      setBusy(saveButton, false);
      saveButton.disabled = !state.dirty;
    }
  }

  saveButton.addEventListener('click', save);

  const keyHandler = (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      save();
    }
  };
  document.addEventListener('keydown', keyHandler);

  const beforeUnload = (event) => {
    if (!state.dirty) return;
    event.preventDefault();
    event.returnValue = '';
  };
  window.addEventListener('beforeunload', beforeUnload);

  window.addEventListener('pagehide', () => {
    clearTimeout(analysisTimer);
    engine?.disable();
    board?.destroy();
    document.removeEventListener('keydown', keyHandler);
    window.removeEventListener('beforeunload', beforeUnload);
  });
}

main();
