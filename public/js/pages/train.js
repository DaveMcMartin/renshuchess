import { Chess } from '../vendor/chess.js';
import { api } from '../api.js';
import { createBoard } from '../board.js';
import { requireUser } from '../session.js';
import { playMoveSound } from '../sound.js';
import { bindHeader, esc, fmtDue, icon, setBusy } from '../ui.js';

const RATING_META = [
  { key: 'again', label: 'Again', hint: 'Forgot it' },
  { key: 'hard', label: 'Hard', hint: 'Struggled' },
  { key: 'good', label: 'Good', hint: 'Recalled it' },
  { key: 'easy', label: 'Easy', hint: 'Instant' },
];

function colorAt(startFen, ply) {
  const [, turn = 'w'] = startFen.split(' ');
  if (turn === 'w') return ply % 2 === 0 ? 'w' : 'b';
  return ply % 2 === 0 ? 'b' : 'w';
}

function fullMoveNumber(startFen, ply) {
  const [, turn = 'w', , , , fullmove = '1'] = startFen.split(' ');
  return Number(fullmove) + Math.floor((ply + (turn === 'b' ? 1 : 0)) / 2);
}

function secondsLabel(ms) {
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

async function main() {
  const me = await requireUser();
  const query = new URLSearchParams(location.search);
  const lineId = query.get('id');
  if (!lineId) {
    location.assign('/home.html');
    return;
  }

  let data;
  try {
    data = await api.get(`/api/train/${lineId}`);
  } catch (error) {
    if (error.status === 404) {
      location.assign('/home.html');
      return;
    }
    throw error;
  }

  const { line, study, chapter, card, previews } = data;
  const queue = query.get('queue') === '1';
  const startMode =
    query.get('mode') === 'learn' ? 'learn' : query.get('mode') === 'quiz' ? 'quiz' : card?.phase === 'learning' ? 'learn' : 'quiz';
  const userColor = line.side === 'white' ? 'w' : 'b';
  const moves = line.moves;
  const userMoveCount = moves.filter((_, index) => colorAt(line.startFen, index) === userColor).length;

  document.title = `${line.title} — Renshuchess`;
  document.querySelector('#study-link').href = `/study.html?id=${encodeURIComponent(study.id)}`;
  document.querySelector('#study-link-title').textContent = study.title;
  document.querySelector('#chapter-title').textContent = chapter.title;
  document.querySelector('#train-title').textContent = line.title;
  document.querySelector('#train-subtitle').textContent = `${moves.length} plies · you play ${line.side}${queue ? ' · queue mode' : ''}`;
  const lineSide = document.querySelector('#line-side');
  lineSide.textContent = line.side;
  lineSide.className = `side-badge side-${line.side}`;
  const notesSide = document.querySelector('#notes-side');
  notesSide.textContent = line.side === 'white' ? 'White' : 'Black';
  notesSide.className = `side-badge side-${line.side}`;
  bindHeader(me);

  const statusEl = document.querySelector('#train-status');
  const progressEl = document.querySelector('#train-progress');
  const notesEl = document.querySelector('#notes');
  const hintBtn = document.querySelector('#hint-btn');
  const modeBadge = document.querySelector('#mode-badge');
  const resultPanel = document.querySelector('#result-panel');
  progressEl.textContent = `0 / ${moves.length} plies`;

  if (!moves.length) {
    statusEl.textContent = 'This line has no moves yet.';
    resultPanel.hidden = false;
    resultPanel.innerHTML = `
      <div class="eyebrow">Empty line</div>
      <h2>Nothing to train here yet.</h2>
      <p class="modal-text">Open the editor and play a few moves onto the board.</p>
      <a class="btn btn-primary" href="/editor.html?id=${encodeURIComponent(line.id)}">Edit line</a>
    `;
    return;
  }

  const board = createBoard(document.querySelector('#train-board'), {
    fen: line.startFen,
    orientation: line.side,
    interactive: false,
    onMove: handleUserMove,
  });

  let chess = new Chess(line.startFen);
  let ply = 0;
  let mode = startMode;
  let misses = 0;
  let ended = false;
  let ratingPending = false;
  let timer = null;
  let quizStarted = 0;

  function setStatus(text, kind = '') {
    statusEl.textContent = text;
    statusEl.className = `train-status${kind ? ` is-${kind}` : ''}`;
  }

  function renderNotes() {
    if (!ply) {
      clearNotes();
      return;
    }
    const rows = [];
    for (let index = 0; index < ply; index++) {
      const move = moves[index];
      const number = fullMoveNumber(line.startFen, index);
      let row = rows[rows.length - 1];
      if (!row || row.number !== number) {
        row = { number, moves: [] };
        rows.push(row);
      }
      row.moves.push({ ...move, color: colorAt(line.startFen, index) });
    }
    notesEl.innerHTML = rows
      .map((row) => {
        const label = `${row.number}${row.moves[0].color === 'w' ? '.' : '…'}`;
        const comments = row.moves
          .filter((move) => move.comment)
          .map(
            (move) =>
              `<p class="note-comment"><span>${esc(move.san)}</span>${esc(move.comment)}</p>`,
          )
          .join('');
        return `<div class="move-note">
          <div class="note-moves">
            <span class="note-no">${label}</span>
            ${row.moves
              .map(
                (move) =>
                  `<span class="note-san${move.color === userColor ? ' is-you' : ''}">${esc(move.san)}</span>`,
              )
              .join('')}
          </div>
          ${comments}
        </div>`;
      })
      .join('');
    notesEl.scrollTop = notesEl.scrollHeight;
  }

  function clearNotes() {
    notesEl.innerHTML = `<div class="panel-empty">Played moves and their notes will appear here.</div>`;
  }

  function updateModeBadge() {
    modeBadge.textContent = mode === 'learn' ? 'Learning' : 'Quiz';
    modeBadge.classList.toggle('status-quiz', mode === 'quiz');
  }

  function applyMove(move) {
    try {
      chess.move({
        from: move.uci.slice(0, 2),
        to: move.uci.slice(2, 4),
        promotion: move.uci.length > 4 ? move.uci[4] : undefined,
      });
    } catch {
      setStatus('This line has an invalid move. Open the editor to fix it.', 'wrong');
      ended = true;
      return;
    }
    board.setPosition(chess.fen(), {
      lastMove: { from: move.uci.slice(0, 2), to: move.uci.slice(2, 4) },
    });
    playMoveSound(move.san);
    ply += 1;
    progressEl.textContent = `${ply} / ${moves.length} plies`;
    renderNotes();
    schedule();
  }

  function schedule() {
    if (ended) return;
    if (ply >= moves.length) {
      finishPhase();
      return;
    }
    const turn = chess.turn();
    if (turn !== userColor) {
      board.setInteractive(false);
      hintBtn.hidden = true;
      setStatus(mode === 'learn' ? 'Opponent replies…' : 'Opponent…');
      timer = setTimeout(() => applyMove(moves[ply]), 440);
    } else {
      board.setInteractive(true);
      hintBtn.hidden = mode !== 'learn';
      if (mode === 'learn') {
        const expected = moves[ply];
        board.setArrow(expected.uci.slice(0, 2), expected.uci.slice(2, 4));
      }
      setStatus(mode === 'learn' ? 'Your move. Follow the arrow.' : 'Your move.', 'your');
    }
  }

  function finishPhase() {
    board.setInteractive(false);
    board.setArrow(null);
    hintBtn.hidden = true;
    ended = true;
    if (mode === 'learn') {
      setStatus('Line complete. Quiz time.', 'success');
      resultPanel.hidden = false;
      resultPanel.innerHTML = `
        <div class="eyebrow">Line learned</div>
        <h2>Ready to quiz it?</h2>
        <p class="modal-text">The same line from the start, without hints. When you finish, you will choose how well you remembered it and the scheduler takes over.</p>
        <div class="result-actions">
          <button class="btn btn-primary" type="button" id="start-quiz">${icon('play')} Start quiz</button>
          <a class="btn btn-quiet" href="/study.html?id=${encodeURIComponent(study.id)}">Back to study</a>
        </div>
      `;
      resultPanel.querySelector('#start-quiz').addEventListener('click', startQuiz);
      return;
    }

    const elapsed = quizStarted ? Date.now() - quizStarted : 0;
    const accuracy = userMoveCount ? Math.max(0, Math.round(((userMoveCount - misses) / userMoveCount) * 100)) : 100;
    const suggested = misses === 0 ? 'good' : misses === 1 ? 'hard' : 'again';
    setStatus('Quiz complete. How did that feel?', 'success');
    resultPanel.hidden = false;
    resultPanel.innerHTML = `
      <div class="eyebrow">Quiz complete</div>
      <h2>How well did you recall it?</h2>
      <div class="result-stats">
        <span><strong>${accuracy}%</strong> accuracy</span>
        <span><strong>${misses}</strong> miss${misses === 1 ? '' : 'es'}</span>
        <span><strong>${secondsLabel(elapsed)}</strong> time</span>
      </div>
      <div class="rating-grid">
        ${RATING_META.map(
          (rating) => `<button class="rating-btn${rating.key === suggested ? ' is-suggested' : ''}" type="button" data-rating="${rating.key}">
            <span>${rating.label}</span>
            <small>${previews?.[rating.key]?.label || ''}</small>
            ${rating.key === suggested ? '<em>suggested</em>' : ''}
          </button>`,
        ).join('')}
      </div>
      <p class="rating-help">Your choice sets the next review. The interval adapts as you keep training.</p>
    `;
    for (const button of resultPanel.querySelectorAll('[data-rating]')) {
      button.addEventListener('click', () => submitRating(button.dataset.rating, button));
    }
  }

  async function submitRating(rating, button) {
    if (ratingPending) return;
    ratingPending = true;
    const buttons = [...resultPanel.querySelectorAll('[data-rating]')];
    for (const item of buttons) item.disabled = true;
    setBusy(button, true);
    try {
      const result = await api.post(`/api/train/${line.id}/review`, { rating });
      await nextAfterRating(result, rating);
    } catch (error) {
      setBusy(button, false);
      for (const item of buttons) item.disabled = false;
      ratingPending = false;
      setStatus(error.message, 'wrong');
    }
  }

  async function nextAfterRating(result, rating) {
    const home = await api.get('/api/home');
    const next = home.due[0];
    if (queue && next) {
      location.assign(`/train.html?id=${encodeURIComponent(next.lineId)}&queue=1`);
      return;
    }
    resultPanel.innerHTML = `
      <div class="done-mark">${icon('check')}</div>
      <div class="eyebrow">Logged</div>
      <h2>${RATING_META.find((item) => item.key === rating)?.label || 'Done'}.</h2>
      <p class="modal-text">Next review ${esc(fmtDue(result.card.dueAt))}.</p>
      <div class="result-actions">
        ${next ? `<button class="btn btn-primary" type="button" id="next-due">${icon('play')} Next due line</button>` : ''}
        <a class="btn btn-quiet" href="/study.html?id=${encodeURIComponent(study.id)}">Back to study</a>
        <a class="btn btn-quiet" href="/home.html">Home</a>
      </div>
      ${next ? '' : '<p class="rating-help">Queue clear. See you tomorrow.</p>'}
    `;
    resultPanel.querySelector('#next-due')?.addEventListener('click', () => {
      location.assign(`/train.html?id=${encodeURIComponent(next.lineId)}&queue=1`);
    });
  }

  function handleUserMove(attempt) {
    if (ended || ratingPending) return;
    const expected = moves[ply];
    if (!expected) return;
    const uci = `${attempt.from}${attempt.to}${attempt.promotion || ''}`;
    if (uci === expected.uci) {
      applyMove(expected);
      return;
    }
    board.flash(attempt.from);
    if (mode === 'learn') {
      setStatus(`Not quite — the move is ${expected.san}. Try again.`, 'wrong');
      return;
    }
    misses += 1;
    board.setInteractive(false);
    setStatus(`Not quite — ${expected.san} was the move.`, 'wrong');
    timer = setTimeout(() => applyMove(expected), 950);
  }

  hintBtn.addEventListener('click', () => {
    if (mode !== 'learn' || ended) return;
    const expected = moves[ply];
    if (!expected) return;
    setStatus(`The move is ${expected.san}.`, 'hint');
    applyMove(expected);
  });

  function startQuiz() {
    clearTimeout(timer);
    mode = 'quiz';
    misses = 0;
    ply = 0;
    ended = false;
    ratingPending = false;
    chess = new Chess(line.startFen);
    quizStarted = Date.now();
    updateModeBadge();
    clearNotes();
    resultPanel.hidden = true;
    resultPanel.innerHTML = '';
    hintBtn.hidden = true;
    progressEl.textContent = `0 / ${moves.length} plies`;
    board.setPosition(line.startFen, { lastMove: null });
    board.setArrow(null);
    setStatus('Quiz started. No hints now.', 'your');
    schedule();
  }

  updateModeBadge();
  if (mode === 'quiz') quizStarted = Date.now();
  schedule();

  window.addEventListener('pagehide', () => {
    clearTimeout(timer);
    board.destroy();
  });
}

main();
