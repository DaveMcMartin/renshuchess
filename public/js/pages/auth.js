import { api } from '../api.js';
import { createBoard } from '../board.js';
import { clearMe, getMe, safeNext } from '../session.js';
import { mountTurnstile, setBusy, toast } from '../ui.js';

const DEMO_FEN = 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 4 4';

function showSent(email, next) {
  document.querySelector('#auth-panel').hidden = true;
  const sent = document.querySelector('#auth-sent');
  sent.hidden = false;
  sent.querySelector('[data-sent-email]').textContent = email;
  sent.querySelector('#try-again').addEventListener('click', () => {
    const path = document.body.dataset.mode === 'signup' ? '/signup.html' : '/login.html';
    location.assign(`${path}?next=${encodeURIComponent(next)}`);
  });
}

async function main() {
  const mode = document.body.dataset.mode === 'signup' ? 'signup' : 'login';
  const query = new URLSearchParams(location.search);
  const next = safeNext(query.get('next'));
  const me = await getMe().catch(() => null);
  if (me) {
    location.assign(next);
    return;
  }

  const switchLink = document.querySelector('#auth-switch-link');
  if (switchLink) {
    const path = mode === 'signup' ? '/login.html' : '/signup.html';
    switchLink.href = `${path}?next=${encodeURIComponent(next)}`;
  }

  createBoard(document.querySelector('#auth-board'), { fen: DEMO_FEN, interactive: false, decorative: true });

  const error = query.get('error');
  const message = document.querySelector('#auth-message');
  if (error === 'link') {
    message.textContent = 'That sign-in link has expired or was already used. Request a new one below.';
    message.hidden = false;
  } else if (query.get('deleted')) {
    message.textContent = 'Your account and all of its data have been deleted. You can create a new account whenever you want.';
    message.className = 'auth-message is-success';
    message.hidden = false;
  }

  const form = document.querySelector('#auth-form');
  const formError = document.querySelector('#form-error');
  const submit = document.querySelector('#submit-btn');
  const passkeyButton = document.querySelector('#passkey-login');
  const turnstile = await mountTurnstile(document.querySelector('#turnstile-slot')).catch(() => null);

  if (passkeyButton) {
    if (!window.PublicKeyCredential) passkeyButton.hidden = true;
    passkeyButton.addEventListener('click', async () => {
      setBusy(passkeyButton, true);
      formError.hidden = true;
      try {
        const { startAuthentication } = await import('../vendor/webauthn.js');
        const optionsJSON = await api.post('/api/auth/passkey/login/options');
        const response = await startAuthentication({ optionsJSON });
        await api.post('/api/auth/passkey/login/verify', { response });
        clearMe();
        await getMe({ force: true });
        location.assign(next);
      } catch (err) {
        if (err.name === 'NotAllowedError' || err.name === 'AbortError') {
          toast('Passkey sign-in was cancelled', 'error');
        } else {
          toast(err.message || 'Passkey sign-in failed', 'error');
        }
      } finally {
        setBusy(passkeyButton, false);
      }
    });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    formError.hidden = true;
    const data = new FormData(form);
    const body = {
      email: String(data.get('email') || '').trim(),
      turnstileToken: turnstile?.getToken(),
    };
    if (mode === 'signup') body.name = String(data.get('name') || '').trim();
    if (!body.email) {
      formError.textContent = 'Enter your email address.';
      formError.hidden = false;
      return;
    }
    if (mode === 'signup' && !body.name) {
      formError.textContent = 'Tell us your name.';
      formError.hidden = false;
      return;
    }
    setBusy(submit, true);
    try {
      await api.post('/api/auth/request-link', body);
      showSent(body.email, next);
    } catch (err) {
      formError.textContent = err.message;
      formError.hidden = false;
      turnstile?.reset();
    } finally {
      setBusy(submit, false);
    }
  });
}

main();
