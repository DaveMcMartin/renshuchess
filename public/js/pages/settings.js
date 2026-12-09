import { api } from '../api.js';
import { clearMe, getMe, requireUser } from '../session.js';
import { bindHeader, confirmDialog, esc, fmtDate, icon, setBusy, toast } from '../ui.js';

function passkeyRow(passkey) {
  return `<div class="passkey-row">
    <span class="passkey-icon">${icon('key')}</span>
    <span class="passkey-main">
      <strong>Passkey</strong>
      <small>Added ${esc(fmtDate(passkey.createdAt))}${passkey.lastUsedAt ? ` · last used ${esc(fmtDate(passkey.lastUsedAt))}` : ''}</small>
    </span>
    <button class="btn btn-small btn-danger-quiet" type="button" data-remove-passkey="${passkey.id}">Remove</button>
  </div>`;
}

function renderPasskeys(me) {
  const list = document.querySelector('#passkey-list');
  list.innerHTML = me.passkeys.length
    ? `<div class="passkey-list">${me.passkeys.map(passkeyRow).join('')}</div>`
    : `<div class="panel-empty">No passkeys yet. Add one for one-tap sign-in on this device.</div>`;

  for (const button of list.querySelectorAll('[data-remove-passkey]')) {
    button.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Remove this passkey?',
        body: 'You will still be able to sign in with an email link. You can add another passkey later.',
        confirmLabel: 'Remove passkey',
        danger: true,
      });
      if (!ok) return;
      try {
        await api.del(`/api/auth/passkeys/${button.dataset.removePasskey}`);
        toast('Passkey removed', 'success');
        const next = await getMe({ force: true });
        render(next);
      } catch (error) {
        toast(error.message, 'error');
      }
    });
  }
}

function render(me) {
  document.querySelector('#account-name').textContent = me.user.name;
  document.querySelector('#account-email').textContent = me.user.email;
  renderPasskeys(me);
  document.querySelector('#add-passkey').hidden = !window.PublicKeyCredential;
}

async function main() {
  const me = await requireUser();
  bindHeader(me);
  render(me);

  const addButton = document.querySelector('#add-passkey');
  addButton.addEventListener('click', async () => {
    setBusy(addButton, true);
    try {
      const { startRegistration } = await import('../vendor/webauthn.js');
      const optionsJSON = await api.post('/api/auth/passkey/register/options');
      const response = await startRegistration({ optionsJSON });
      await api.post('/api/auth/passkey/register/verify', { response });
      toast('Passkey added', 'success');
      const next = await getMe({ force: true });
      render(next);
    } catch (error) {
      if (error.name === 'NotAllowedError' || error.name === 'AbortError') {
        toast('Passkey creation was cancelled', 'error');
      } else {
        toast(error.message || 'Could not add a passkey', 'error');
      }
      setBusy(addButton, false);
    }
  });

  document.querySelector('#sign-out-settings').addEventListener('click', async () => {
    try {
      await api.post('/api/auth/logout');
    } catch {
      // local sign-out is fine
    }
    clearMe();
    location.assign('/');
  });

  const deleteDialog = document.querySelector('#delete-account-dialog');
  const deleteForm = document.querySelector('#delete-account-form');
  const deleteEmail = deleteForm.querySelector('input[name="email"]');
  const deleteSubmit = document.querySelector('#delete-account-submit');
  const deleteError = deleteForm.querySelector('.form-error');
  document.querySelector('#delete-account-email').textContent = me.user.email;

  const matchesEmail = () => deleteEmail.value.trim().toLowerCase() === me.user.email.toLowerCase();
  deleteEmail.addEventListener('input', () => {
    deleteSubmit.disabled = !matchesEmail();
    deleteError.hidden = true;
  });

  document.querySelector('#delete-account').addEventListener('click', () => {
    deleteForm.reset();
    deleteError.hidden = true;
    deleteSubmit.disabled = true;
    deleteDialog.showModal();
    deleteEmail.focus();
  });

  deleteForm.onsubmit = async (event) => {
    event.preventDefault();
    if (!matchesEmail()) return;
    deleteError.hidden = true;
    setBusy(deleteSubmit, true);
    try {
      await api.del('/api/account');
      clearMe();
      location.assign('/login.html?deleted=1');
    } catch (error) {
      deleteError.textContent = error.message;
      deleteError.hidden = false;
      setBusy(deleteSubmit, false);
      deleteSubmit.disabled = !matchesEmail();
    }
  };
}

main();
