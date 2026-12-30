function bytesToB64url(bytes) {
  let bin = '';
  for (const byte of new Uint8Array(bytes)) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlToBytes(value) {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='));
  return Uint8Array.from(bin, (char) => char.charCodeAt(0));
}

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}

function publicKey(options, registration) {
  const key = {
    ...options,
    challenge: b64urlToBytes(options.challenge),
  };
  if (registration) {
    key.user = { ...options.user, id: b64urlToBytes(options.user.id) };
    key.excludeCredentials = options.excludeCredentials?.map(descriptor);
  } else if (options.allowCredentials?.length) {
    key.allowCredentials = options.allowCredentials.map(descriptor);
  } else {
    delete key.allowCredentials;
  }
  return key;
}

function descriptor(item) {
  return { ...item, id: b64urlToBytes(item.id) };
}

function credentialJson(credential, registration) {
  const response = credential.response;
  return {
    id: credential.id,
    rawId: bytesToB64url(credential.rawId),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults?.() || {},
    response: registration
      ? {
          attestationObject: bytesToB64url(response.attestationObject),
          clientDataJSON: bytesToB64url(response.clientDataJSON),
          transports: response.getTransports?.() || [],
        }
      : {
          authenticatorData: bytesToB64url(response.authenticatorData),
          clientDataJSON: bytesToB64url(response.clientDataJSON),
          signature: bytesToB64url(response.signature),
          userHandle: response.userHandle ? bytesToB64url(response.userHandle) : null,
        },
  };
}

async function ceremony(button, optionsPath, verifyPath, registration, next) {
  button.disabled = true;
  try {
    const options = await post(optionsPath, {});
    const credential = registration
      ? await navigator.credentials.create({ publicKey: publicKey(options, true) })
      : await navigator.credentials.get({ publicKey: publicKey(options, false) });
    await post(verifyPath, { response: credentialJson(credential, registration) });
    location.assign(next);
  } catch (error) {
    button.disabled = false;
    if (error.name === 'NotAllowedError' || error.name === 'AbortError') return;
    alert(error.message || 'Passkey request failed');
  }
}

const login = document.querySelector('#passkey-login');
if (login) {
  if (!window.PublicKeyCredential) login.hidden = true;
  login.addEventListener('click', () =>
    ceremony(login, '/api/auth/passkey/login/options', '/api/auth/passkey/login/verify', false, document.body.dataset.next || '/home'),
  );
}

const add = document.querySelector('#add-passkey');
if (add) {
  if (!window.PublicKeyCredential) add.hidden = true;
  add.addEventListener('click', () =>
    ceremony(add, '/api/auth/passkey/register/options', '/api/auth/passkey/register/verify', true, '/settings'),
  );
}
