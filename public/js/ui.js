import { api } from './api.js';
import { clearMe } from './session.js';

export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function fmtDue(timestamp) {
  if (!timestamp) return 'Not scheduled';
  const diff = timestamp - Date.now();
  if (diff <= 0) {
    return -diff < 60_000 ? 'Due now' : `${relative(-diff)} overdue`;
  }
  return `in ${relative(diff)}`;
}

function relative(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr`;
  const days = Math.round(hours / 24);
  if (days < 31) return `${days} day${days === 1 ? '' : 's'}`;
  const months = Math.round(days / 30.4);
  if (months < 12) return `${months} mo`;
  return `${Math.round(days / 365)} yr`;
}

export function fmtDate(timestamp) {
  if (!timestamp) return '';
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function icon(name) {
  const paths = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    arrowLeft: '<path d="M19 12H5m7-7-7 7 7 7"/>',
    arrowRight: '<path d="M5 12h14m-7-7 7 7-7 7"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    trash: '<path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14M10 11v5M14 11v5"/>',
    pencil: '<path d="m15 5 4 4L7 21H3v-4L15 5Z"/>',
    play: '<path d="m8 5 11 7-11 7V5Z"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9m-3 3 3 3"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>',
    check: '<path d="m5 13 4 4L19 7"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    flip: '<path d="M4 9V7a3 3 0 0 1 3-3h10M20 15v2a3 3 0 0 1-3 3H7M4 9l3-3M4 9l3 3M20 15l-3-3M20 15l-3 3"/>',
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V4H6.5A2.5 2.5 0 0 0 4 6.5v13Z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
    cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
    github:
      '<path d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.7c-2.78.6-3.37-1.34-3.37-1.34-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.6.07-.6 1 .07 1.53 1.03 1.53 1.03.89 1.53 2.34 1.09 2.91.83.09-.65.35-1.09.63-1.34-2.22-.25-4.55-1.11-4.55-4.94 0-1.09.39-1.98 1.03-2.68-.1-.25-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.02a9.56 9.56 0 0 1 5 0c1.91-1.29 2.75-1.02 2.75-1.02.55 1.38.2 2.4.1 2.65.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.69-4.57 4.94.36.31.68.92.68 1.85v2.74c0 .27.18.58.69.48A10 10 0 0 0 12 2Z"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  };
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
}

export function bindHeader(me) {
  for (const el of document.querySelectorAll('[data-user-name]')) el.textContent = me.user.name;
  const button = document.querySelector('[data-logout]');
  if (!button) return;
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await api.post('/api/auth/logout');
    } catch {
      // signing out locally is enough
    }
    clearMe();
    location.assign('/');
  });
}

export function toast(message, type = 'info') {
  const wrap = document.getElementById('toasts');
  if (!wrap) return;
  const node = document.createElement('div');
  node.className = `toast toast-${type}`;
  node.textContent = message;
  wrap.append(node);
  setTimeout(() => node.classList.add('is-leaving'), 3600);
  setTimeout(() => node.remove(), 4100);
}

document.addEventListener('click', (event) => {
  const close = event.target.closest('[data-close]');
  const dialog = close
    ? close.closest('dialog')
    : event.target instanceof HTMLDialogElement
      ? event.target
      : null;
  dialog?.close();
});

export function confirmDialog({ title, body = '', confirmLabel = 'Confirm', danger = false }) {
  const dialog = document.querySelector('#confirm-dialog');
  dialog.querySelector('[data-confirm-title]').textContent = title;
  const bodyEl = dialog.querySelector('[data-confirm-body]');
  bodyEl.textContent = body;
  bodyEl.hidden = !body;
  const confirm = dialog.querySelector('[data-confirm]');
  confirm.textContent = confirmLabel;
  confirm.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
  dialog.showModal();

  return new Promise((resolve) => {
    const finish = (value) => {
      resolve(value);
      dialog.close();
    };
    dialog.querySelector('[data-cancel]').onclick = () => finish(false);
    confirm.onclick = () => finish(true);
    dialog.onclose = () => resolve(false);
  });
}

let configPromise;
export function getConfig() {
  if (!configPromise) configPromise = api.get('/api/config');
  return configPromise;
}

let turnstileScript;
function loadTurnstileScript() {
  if (window.turnstile) return Promise.resolve();
  if (turnstileScript) return turnstileScript;
  turnstileScript = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = resolve;
    script.onerror = () => reject(new Error('Could not load the captcha'));
    document.head.append(script);
  });
  return turnstileScript;
}

export async function mountTurnstile(container) {
  const config = await getConfig();
  if (!config.turnstileSiteKey) {
    container.hidden = true;
    return { getToken: () => undefined, reset() {}, remove() {} };
  }
  await loadTurnstileScript();
  const state = { token: null };
  const widget = window.turnstile.render(container, {
    sitekey: config.turnstileSiteKey,
    theme: 'auto',
    callback: (token) => {
      state.token = token;
    },
    'expired-callback': () => {
      state.token = null;
    },
    'error-callback': () => {
      state.token = null;
    },
  });
  return {
    getToken: () => state.token,
    reset: () => {
      state.token = null;
      window.turnstile.reset(widget);
    },
    remove: () => {
      try {
        window.turnstile.remove(widget);
      } catch {
        // widget already gone
      }
    },
  };
}

export function setBusy(button, on) {
  if (!button) return;
  if (on) {
    button.dataset.label = button.innerHTML;
    button.disabled = true;
    button.classList.add('is-busy');
    button.textContent = 'One moment…';
  } else {
    button.disabled = false;
    button.classList.remove('is-busy');
    if (button.dataset.label) button.innerHTML = button.dataset.label;
  }
}

export function loadingPanel(label = 'Loading') {
  return `<div class="loading-panel"><span class="spinner" aria-hidden="true"></span><span>${esc(label)}…</span></div>`;
}

export function emptyState({ title, body = '', action = '' }) {
  return `<div class="empty-state">
    <div class="empty-mark">${icon('book')}</div>
    <h3>${esc(title)}</h3>
    ${body ? `<p>${esc(body)}</p>` : ''}
    ${action}
  </div>`;
}

