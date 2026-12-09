import { api } from '../api.js';
import { parsePgn } from '../pgn.js';
import { requireUser } from '../session.js';
import {
  bindHeader,
  confirmDialog,
  emptyState,
  esc,
  fmtDue,
  icon,
  setBusy,
  toast,
} from '../ui.js';

function sideBadge(side) {
  return `<span class="side-badge side-${side}">${side === 'white' ? 'White' : 'Black'}</span>`;
}

function statusBadge(line) {
  if (line.phase === 'learning') return '<span class="status status-new">New</span>';
  if (line.dueAt && line.dueAt <= Date.now()) return '<span class="status status-due">Due now</span>';
  return `<span class="status">${esc(fmtDue(line.dueAt))}</span>`;
}

function lineRow(line) {
  return `<div class="line-row">
    <a class="line-main" href="/editor.html?id=${encodeURIComponent(line.id)}">
      <span class="line-title">${esc(line.title)}</span>
      <span class="line-meta">${line.moveCount} move${line.moveCount === 1 ? '' : 's'} ${sideBadge(line.side)}</span>
    </a>
    ${statusBadge(line)}
    <div class="line-actions">
      <a class="btn btn-small btn-primary" href="/train.html?id=${encodeURIComponent(line.id)}${line.phase === 'learning' ? '&mode=learn' : ''}">
        ${icon('play')} ${line.phase === 'learning' ? 'Learn' : 'Train'}
      </a>
      <a class="icon-btn" href="/editor.html?id=${encodeURIComponent(line.id)}" aria-label="Edit line" title="Edit line">${icon('pencil')}</a>
    </div>
  </div>`;
}

function chapterSection(chapter) {
  return `<section class="chapter-card">
    <div class="chapter-head">
      <div>
        <h2>${esc(chapter.title)}</h2>
        <span class="chapter-count">${chapter.lines.length} line${chapter.lines.length === 1 ? '' : 's'}</span>
      </div>
      <div class="chapter-actions">
        <button class="btn btn-small" type="button" data-add-line="${chapter.id}">${icon('plus')} Add line</button>
        <button class="icon-btn" type="button" data-rename-chapter="${chapter.id}" data-title="${esc(chapter.title)}" aria-label="Rename chapter" title="Rename chapter">${icon('pencil')}</button>
        <button class="icon-btn icon-btn-danger" type="button" data-delete-chapter="${chapter.id}" data-title="${esc(chapter.title)}" aria-label="Delete chapter" title="Delete chapter">${icon('trash')}</button>
      </div>
    </div>
    ${
      chapter.lines.length
        ? `<div class="line-list">${chapter.lines.map(lineRow).join('')}</div>`
        : `<div class="chapter-empty">No lines in this chapter yet.</div>`
    }
  </section>`;
}

function newChapterDialog(studyId, onCreated) {
  const dialog = document.querySelector('#chapter-dialog');
  const form = dialog.querySelector('form');
  const error = dialog.querySelector('.form-error');
  const submit = dialog.querySelector('[type="submit"]');
  form.reset();
  error.hidden = true;
  setBusy(submit, false);
  form.onsubmit = async (event) => {
    event.preventDefault();
    error.hidden = true;
    const title = String(new FormData(form).get('title') || '').trim();
    if (!title) {
      error.textContent = 'Give the chapter a title.';
      error.hidden = false;
      return;
    }
    setBusy(submit, true);
    try {
      await api.post(`/api/studies/${studyId}/chapters`, { title });
      dialog.close();
      onCreated();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      setBusy(submit, false);
    }
  };
  dialog.showModal();
}

function renameChapterDialog(chapterId, title, onDone) {
  const dialog = document.querySelector('#rename-chapter-dialog');
  const form = dialog.querySelector('form');
  const submit = dialog.querySelector('[type="submit"]');
  const error = dialog.querySelector('.form-error');
  form.reset();
  error.hidden = true;
  setBusy(submit, false);
  dialog.querySelector('[data-chapter-name]').textContent = title;
  form.elements.title.value = title;
  form.onsubmit = async (event) => {
    event.preventDefault();
    const nextTitle = String(new FormData(form).get('title') || '').trim();
    if (!nextTitle) {
      error.textContent = 'Give the chapter a title.';
      error.hidden = false;
      return;
    }
    setBusy(submit, true);
    try {
      await api.patch(`/api/chapters/${chapterId}`, { title: nextTitle });
      dialog.close();
      onDone();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      setBusy(submit, false);
    }
  };
  dialog.showModal();
}

function newLineDialog(chapter, onCreated) {
  const dialog = document.querySelector('#line-dialog');
  const form = dialog.querySelector('form');
  const error = dialog.querySelector('.form-error');
  const submit = dialog.querySelector('[type="submit"]');
  form.reset();
  error.hidden = true;
  setBusy(submit, false);
  dialog.querySelector('[data-chapter-name]').textContent = chapter.title;
  form.onsubmit = async (event) => {
    event.preventDefault();
    error.hidden = true;
    const data = new FormData(form);
    const fen = String(data.get('startFen') || '').trim();
    const pgn = String(data.get('pgn') || '').trim();
    let imported = null;
    if (pgn) {
      try {
        imported = parsePgn(pgn, fen);
      } catch {
        error.textContent = 'That PGN could not be read.';
        error.hidden = false;
        return;
      }
      if (!imported.moves.length) {
        error.textContent = 'The PGN has no moves.';
        error.hidden = false;
        return;
      }
      if (imported.moves.length > 300) {
        error.textContent = 'The PGN is longer than 300 plies.';
        error.hidden = false;
        return;
      }
    }
    const title =
      String(data.get('title') || '').trim() ||
      imported?.headers?.Opening ||
      (imported ? 'Imported line' : '');
    const side = data.get('side');
    const startFen = imported ? imported.startFen : fen;
    setBusy(submit, true);
    try {
      const result = await api.post(`/api/chapters/${chapter.id}/lines`, { title, side, startFen });
      if (imported) {
        await api.put(`/api/lines/${result.line.id}`, { title, side, startFen, moves: imported.moves });
      }
      dialog.close();
      onCreated(result.line);
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      setBusy(submit, false);
    }
  };
  dialog.showModal();
}

function editStudyDialog(study, onDone) {
  const dialog = document.querySelector('#study-dialog');
  const form = dialog.querySelector('form');
  const error = dialog.querySelector('.form-error');
  const submit = dialog.querySelector('[type="submit"]');
  form.reset();
  error.hidden = true;
  setBusy(submit, false);
  dialog.querySelector('[data-study-name]').textContent = study.title;
  form.elements.title.value = study.title;
  form.elements.description.value = study.description || '';
  form.onsubmit = async (event) => {
    event.preventDefault();
    error.hidden = true;
    const data = new FormData(form);
    const title = String(data.get('title') || '').trim();
    if (!title) {
      error.textContent = 'Give the study a title.';
      error.hidden = false;
      return;
    }
    setBusy(submit, true);
    try {
      await api.patch(`/api/studies/${study.id}`, {
        title,
        description: String(data.get('description') || '').trim(),
      });
      dialog.close();
      onDone();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      setBusy(submit, false);
    }
  };
  dialog.showModal();
}

async function main() {
  const studyId = new URLSearchParams(location.search).get('id');
  if (!studyId) {
    location.assign('/studies.html');
    return;
  }

  const me = await requireUser();
  let data;
  try {
    data = await api.get(`/api/studies/${studyId}`);
  } catch (error) {
    if (error.status === 404) {
      location.assign('/studies.html');
      return;
    }
    throw error;
  }
  bindHeader(me);

  async function refresh() {
    data = await api.get(`/api/studies/${studyId}`);
    render();
  }

  function bindChapterActions(chapters) {
    for (const button of document.querySelectorAll('[data-add-line]')) {
      button.addEventListener('click', () => {
        const chapter = chapters.find((item) => item.id === button.dataset.addLine);
        if (!chapter) return;
        newLineDialog(chapter, (line) => location.assign(`/editor.html?id=${encodeURIComponent(line.id)}`));
      });
    }
    for (const button of document.querySelectorAll('[data-rename-chapter]')) {
      button.addEventListener('click', () =>
        renameChapterDialog(button.dataset.renameChapter, button.dataset.title, () =>
          refresh().then(() => toast('Chapter renamed', 'success')),
        ),
      );
    }
    for (const button of document.querySelectorAll('[data-delete-chapter]')) {
      button.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: 'Delete this chapter?',
          body: `“${button.dataset.title}” and every line inside it will be deleted.`,
          confirmLabel: 'Delete chapter',
          danger: true,
        });
        if (!ok) return;
        await api.del(`/api/chapters/${button.dataset.deleteChapter}`);
        await refresh();
        toast('Chapter deleted', 'success');
      });
    }
  }

  function render() {
    const { study, chapters } = data;
    document.title = `${study.title} — Renshuchess`;
    document.querySelector('#study-title').textContent = study.title;
    document.querySelector('#study-subtitle').textContent = study.description || 'No description yet.';
    document.querySelector('#chapters').innerHTML = chapters.length
      ? `<div class="chapter-stack">${chapters.map(chapterSection).join('')}</div>`
      : emptyState({
          title: 'No chapters yet',
          body: 'Chapters keep related lines together. Add one, then start playing moves onto the board.',
          action: `<button class="btn btn-primary" type="button" id="empty-add-chapter">${icon('plus')} Add a chapter</button>`,
        });
    document.querySelector('#empty-add-chapter')?.addEventListener('click', openChapter);
    bindChapterActions(chapters);
  }

  const openChapter = () =>
    newChapterDialog(studyId, () => refresh().then(() => toast('Chapter created', 'success')));

  document.querySelector('#add-chapter').addEventListener('click', openChapter);
  document.querySelector('#edit-study').addEventListener('click', () =>
    editStudyDialog(data.study, () => refresh().then(() => toast('Study updated', 'success'))),
  );
  document.querySelector('#delete-study').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Delete this study?',
      body: `“${data.study.title}” and all its chapters, lines, and review history will be deleted. This cannot be undone.`,
      confirmLabel: 'Delete study',
      danger: true,
    });
    if (!ok) return;
    await api.del(`/api/studies/${studyId}`);
    location.assign('/studies.html');
  });

  render();
}

main();
