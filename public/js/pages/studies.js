import { api } from '../api.js';
import { requireUser } from '../session.js';
import { bindHeader, emptyState, esc, icon, setBusy, toast } from '../ui.js';

function studyCard(study) {
  return `<a class="study-card" href="/study.html?id=${encodeURIComponent(study.id)}">
    <div class="study-card-head">
      <span class="eyebrow">Study</span>
      ${study.dueCount ? `<span class="pill pill-due">${study.dueCount} due</span>` : ''}
    </div>
    <h3>${esc(study.title)}</h3>
    <p class="study-desc">${study.description ? esc(study.description) : 'No description yet.'}</p>
    <div class="study-stats">
      <span><strong>${study.chapterCount}</strong> chapter${study.chapterCount === 1 ? '' : 's'}</span>
      <span><strong>${study.lineCount}</strong> line${study.lineCount === 1 ? '' : 's'}</span>
      ${study.newCount ? `<span><strong>${study.newCount}</strong> new</span>` : ''}
    </div>
    <span class="study-arrow">${icon('arrowRight')}</span>
  </a>`;
}

function openStudyDialog(onCreated) {
  const dialog = document.querySelector('#new-study-dialog');
  const form = dialog.querySelector('form');
  const error = dialog.querySelector('.form-error');
  const submit = dialog.querySelector('[type="submit"]');
  form.reset();
  error.hidden = true;
  setBusy(submit, false);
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
      const result = await api.post('/api/studies', {
        title,
        description: String(data.get('description') || '').trim(),
      });
      dialog.close();
      onCreated(result.study);
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      setBusy(submit, false);
    }
  };
  dialog.showModal();
}

function render(studies) {
  const content = document.querySelector('#studies-content');
  content.innerHTML = studies.length
    ? `<div class="study-grid">${studies.map(studyCard).join('')}</div>`
    : emptyState({
        title: 'No studies yet',
        body: 'Create your first study, add a chapter, then play your line onto the board.',
        action: `<button class="btn btn-primary" type="button" id="empty-new-study">${icon('plus')} Create a study</button>`,
      });

  const open = () =>
    openStudyDialog((study) => {
      toast('Study created', 'success');
      location.assign(`/study.html?id=${encodeURIComponent(study.id)}`);
    });
  document.querySelector('#new-study')?.addEventListener('click', open);
  document.querySelector('#empty-new-study')?.addEventListener('click', open);
}

async function main() {
  const me = await requireUser();
  const data = await api.get('/api/studies');
  bindHeader(me);
  render(data.studies);
}

main();
