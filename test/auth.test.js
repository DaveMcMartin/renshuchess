import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanup,
  currentUser,
  loginOptions,
  logout,
  me,
  registerOptions,
  removePasskey,
  requestLink,
  requireUser,
  verifyMagicLink,
} from '../src/auth.js';
import { createSession, createUser, request } from './helpers/auth.js';
import { makeEnv } from './helpers/d1.js';

async function signup(env, emails, { name = 'Ada Lovelace', email = 'ada@example.test' } = {}) {
  const response = await requestLink(
    env,
    request('POST', '/api/auth/request-link', { body: { name, email } }),
  );
  assert.equal(response.status, 200);
  assert.equal(emails.length, 1);
  const link = emails[0].text.match(/https?:\/\/\S+/)?.[0];
  assert.ok(link);
  const verified = await verifyMagicLink(env, new Request(link));
  assert.equal(verified.status, 302);
  assert.equal(verified.headers.get('location'), '/home.html');
  const cookie = verified.headers.get('set-cookie') || '';
  const token = cookie.match(/rc_session=([^;]+)/)?.[1];
  assert.ok(token);
  return { token, link };
}

test('signup, magic-link sign-in, session, and logout work end to end', async () => {
  const { env, emails } = makeEnv();
  const { token } = await signup(env, emails);

  const meResponse = await me(env, request('GET', '/api/me', { token }));
  assert.equal(meResponse.status, 200);
  const meBody = await meResponse.json();
  assert.equal(meBody.user.email, 'ada@example.test');
  assert.equal(meBody.user.name, 'Ada Lovelace');
  assert.equal(meBody.passkeys.length, 0);

  const user = await currentUser(env, request('GET', '/api/me', { token }));
  assert.equal(user.email, 'ada@example.test');

  const out = await logout(env, request('POST', '/api/auth/logout', { token }));
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie') || '', /Max-Age=0/);
  await assert.rejects(() => requireUser(env, request('GET', '/api/me', { token })), { status: 401 });
  assert.equal(await currentUser(env, request('GET', '/api/me', { token })), null);
});

test('magic links are one-time and unknown login emails do not send mail', async () => {
  const { env, emails } = makeEnv();
  const { link } = await signup(env, emails, { email: 'once@example.test' });
  const again = await verifyMagicLink(env, new Request(link));
  assert.equal(again.status, 302);
  assert.equal(again.headers.get('location'), '/login.html?error=link');

  emails.length = 0;
  const response = await requestLink(
    env,
    request('POST', '/api/auth/request-link', { body: { email: 'missing@example.test' } }),
  );
  assert.equal(response.status, 200);
  assert.equal(emails.length, 0);
});

test('signup and login rate limits are scoped by email', async () => {
  const { env } = makeEnv();
  for (let i = 0; i < 3; i++) {
    const response = await requestLink(
      env,
      request('POST', '/api/auth/request-link', {
        body: { name: 'Rate User', email: 'rate@example.test' },
      }),
    );
    assert.equal(response.status, 200);
  }
  await assert.rejects(
    () =>
      requestLink(
        env,
        request('POST', '/api/auth/request-link', {
          body: { name: 'Rate User', email: 'rate@example.test' },
        }),
      ),
    { status: 429 },
  );
});

test('passkey options create challenges and removePasskey is ownership-scoped', async () => {
  const { env } = makeEnv();
  const owner = await createUser(env, { email: 'owner@example.test' });
  const other = await createUser(env, { email: 'other@example.test' });
  const ownerToken = await createSession(env, owner.id);
  const otherToken = await createSession(env, other.id);

  const options = await registerOptions(env, request('POST', '/api/auth/passkey/register/options', { token: ownerToken }));
  assert.equal(options.status, 200);
  const optionsBody = await options.json();
  assert.ok(optionsBody.challenge);
  assert.match(options.headers.get('set-cookie') || '', /rc_pk=/);

  const login = await loginOptions(env, request('POST', '/api/auth/passkey/login/options', { origin: 'http://localhost:8787' }));
  assert.equal(login.status, 200);
  assert.ok((await login.json()).challenge);

  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO passkeys (id, user_id, credential_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind('pk_owner', owner.id, 'cred_owner', 'public_key', 0, '[]', now)
    .run();

  await assert.rejects(
    () => removePasskey(env, request('DELETE', '/api/auth/passkeys/pk_owner', { token: otherToken }), 'pk_owner'),
    { status: 404 },
  );
  const removed = await removePasskey(
    env,
    request('DELETE', '/api/auth/passkeys/pk_owner', { token: ownerToken }),
    'pk_owner',
  );
  assert.equal(removed.status, 200);
});

test('cleanup removes expired sessions, used links, old rate limits, and unverified users', async () => {
  const { env } = makeEnv();
  const user = await createUser(env, { email: 'cleanup@example.test' });
  const old = Date.now() - 10 * 24 * 60 * 60 * 1000;
  await env.DB.prepare('UPDATE users SET email_verified_at = NULL, created_at = ? WHERE id = ?').bind(old, user.id).run();
  await env.DB.prepare(
    'INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  )
    .bind('expired_session', user.id, old, old)
    .run();
  await env.DB.prepare(
    'INSERT INTO magic_tokens (id, user_id, email, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind('used_token', user.id, user.email, old, old, old)
    .run();
  await env.DB.prepare('INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, ?)')
    .bind('old-limit', old, 1)
    .run();

  await cleanup(env);

  const counts = await env.DB.prepare(
    `SELECT
      (SELECT COUNT(*) FROM users WHERE id = ?) AS users,
      (SELECT COUNT(*) FROM sessions WHERE user_id = ?) AS sessions,
      (SELECT COUNT(*) FROM magic_tokens WHERE user_id = ?) AS tokens,
      (SELECT COUNT(*) FROM rate_limits WHERE key = ?) AS limits`,
  )
    .bind(user.id, user.id, user.id, 'old-limit')
    .first();
  assert.deepEqual({ ...counts }, { users: 0, sessions: 0, tokens: 0, limits: 0 });
});

test('an existing user can request a login link without creating a duplicate account', async () => {
  const { env, emails } = makeEnv();
  const { token } = await signup(env, emails, { name: 'Existing', email: 'existing@example.test' });
  assert.ok(token);
  const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  emails.length = 0;
  const response = await requestLink(
    env,
    request('POST', '/api/auth/request-link', { body: { email: 'existing@example.test' } }),
  );
  assert.equal(response.status, 200);
  const after = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  assert.equal(before.n, after.n);
  assert.equal(emails.length, 1);
});

test('Turnstile is required and verified when configured', async () => {
  const { env } = makeEnv();
  env.TURNSTILE_SITE_KEY = 'site-key';
  env.TURNSTILE_SECRET = 'secret-key';
  const originalFetch = globalThis.fetch;
  try {
    await assert.rejects(
      () =>
        requestLink(
          env,
          request('POST', '/api/auth/request-link', { body: { name: 'No token', email: 'token@example.test' } }),
        ),
      { status: 400 },
    );

    globalThis.fetch = async () => Response.json({ success: false });
    await assert.rejects(
      () =>
        requestLink(
          env,
          request('POST', '/api/auth/request-link', {
            body: { name: 'Bad token', email: 'bad@example.test', turnstileToken: 'bad' },
          }),
        ),
      { status: 400 },
    );

    let body;
    globalThis.fetch = async (_url, options) => {
      body = options.body;
      return Response.json({ success: true });
    };
    const ok = await requestLink(
      env,
      request('POST', '/api/auth/request-link', {
        body: { name: 'Good token', email: 'good@example.test', turnstileToken: 'good' },
      }),
    );
    assert.equal(ok.status, 200);
    assert.equal(body.get('secret'), 'secret-key');
    assert.equal(body.get('response'), 'good');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
