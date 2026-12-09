import { api } from '../api.js';
import { requireUser } from '../session.js';
import { bindHeader, esc, fmtDue, icon } from '../ui.js';

function greeting() {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

function dueRow(item) {
  return `<a class="queue-row" href="/train.html?id=${encodeURIComponent(item.lineId)}">
    <span class="queue-main">
      <span class="queue-title">${esc(item.title)}</span>
      <span class="queue-meta">${esc(item.studyTitle)} · ${esc(item.chapterTitle)} · ${item.moveCount} moves</span>
    </span>
    <span class="side-badge side-${item.side}">${item.side}</span>
    <span class="queue-due">${esc(fmtDue(item.dueAt))}</span>
    <span class="queue-go">${icon('chevronRight')}</span>
  </a>`;
}

function newRow(item) {
  return `<a class="queue-row queue-row-new" href="/train.html?id=${encodeURIComponent(item.lineId)}&mode=learn">
    <span class="queue-main">
      <span class="queue-title">${esc(item.title)}</span>
      <span class="queue-meta">${esc(item.studyTitle)} · ${esc(item.chapterTitle)} · ${item.moveCount} moves</span>
    </span>
    <span class="side-badge side-${item.side}">${item.side}</span>
    <span class="queue-go">${icon('play')}</span>
  </a>`;
}

async function main() {
  const me = await requireUser();
  const data = await api.get('/api/home');
  bindHeader(me);

  const firstName = me.user.name.split(/\s+/)[0];
  const due = data.due;
  const fresh = data.newLines;
  const { due: dueCount, learning: learningCount, studies: studyCount } = data.counts;

  document.querySelector('#home-date').textContent = new Date().toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });
  document.querySelector('#home-greeting').textContent = `${greeting()}, ${firstName}.`;
  document.querySelector('#home-subtitle').textContent =
    dueCount > 0
      ? `${dueCount} line${dueCount === 1 ? '' : 's'} ready for review.`
      : studyCount === 0
        ? 'Your queue is empty. Create a study to get started.'
        : 'Nothing due right now. A good day to add a line.';

  const dueHero = document.querySelector('#due-hero');
  dueHero.classList.toggle('is-clear', dueCount === 0);
  document.querySelector('#due-eyebrow').textContent = dueCount ? 'Review queue' : 'Queue clear';
  document.querySelector('#due-number').textContent = dueCount;
  document.querySelector('#due-label').textContent = dueCount === 1 ? 'line due' : 'lines due';

  const dueSide = document.querySelector('#due-side');
  dueSide.innerHTML = dueCount
    ? `<button class="btn btn-primary btn-lg" type="button" id="start-training">Start training ${icon('arrowRight')}</button>
       <p>${esc(fmtDue(due[0].dueAt))} · first up: ${esc(due[0].title)}</p>`
    : `<div class="clear-mark">${icon('check')}</div>
       <p>${
         learningCount
           ? `${learningCount} new line${learningCount === 1 ? '' : 's'} waiting to be learned.`
           : studyCount === 0
             ? 'Nothing scheduled. Add a study to get started.'
             : 'Nothing scheduled. You are up to date.'
       }</p>
       <a class="btn btn-quiet" href="/studies.html">${studyCount === 0 ? 'Create a study' : 'Go to studies'}</a>`;
  dueSide.querySelector('#start-training')?.addEventListener('click', () => {
    location.assign(`/train.html?id=${encodeURIComponent(due[0].lineId)}&queue=1`);
  });

  document.querySelector('#due-count').textContent = dueCount;
  document.querySelector('#due-list').innerHTML = due.length
    ? `<div class="queue-list">${due.slice(0, 8).map(dueRow).join('')}</div>`
    : `<div class="panel-empty">Nothing due. Enjoy the calm.</div>`;
  const dueFoot = document.querySelector('#due-foot');
  dueFoot.hidden = dueCount <= 8;
  dueFoot.textContent = `${dueCount - 8} more in the queue. Start training to work through them.`;

  document.querySelector('#new-count').textContent = learningCount;
  document.querySelector('#new-list').innerHTML = fresh.length
    ? `<div class="queue-list">${fresh.slice(0, 6).map(newRow).join('')}</div>`
    : `<div class="panel-empty">All lines have been learned at least once.</div>`;
  const newFoot = document.querySelector('#new-foot');
  newFoot.hidden = learningCount <= 6;
  newFoot.textContent = `${learningCount - 6} more waiting in your studies.`;

  document.querySelector('#passkey-tip').hidden = me.passkeys.length > 0;
}

main();
