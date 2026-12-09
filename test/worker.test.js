import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../src/index.js';
import { createUser } from './helpers/auth.js';
import { makeEnv } from './helpers/d1.js';

function withAssets(env) {
  return {
    ...env,
    ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        return new Response(`asset:${path}`, { headers: { 'Content-Type': 'text/html' } });
      },
    },
  };
}

function api(method, path, { body, cookie, origin = 'http://localhost:8787', headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  if (origin) finalHeaders.Origin = origin;
  if (cookie) finalHeaders.Cookie = cookie;
  return new Request(`http://localhost:8787${path}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('root and static assets are served from ASSETS while API is handled by the Worker', async () => {
  const { env } = makeEnv();
  const bound = withAssets(env);
  const root = await worker.fetch(new Request('http://localhost:8787/'), bound);
  assert.equal(await root.text(), 'asset:/index.html');

  const page = await worker.fetch(new Request('http://localhost:8787/privacy.html'), bound);
  assert.equal(await page.text(), 'asset:/privacy.html');

  const config = await worker.fetch(new Request('http://localhost:8787/api/config'), bound);
  assert.equal(config.status, 200);
  assert.deepEqual(await config.json(), { turnstileSiteKey: '', rpName: 'Renshuchess Test' });
});

test('API errors carry security headers and unknown routes are JSON 404s', async () => {
  const { env } = makeEnv();
  const bound = withAssets(env);
  const response = await worker.fetch(new Request('http://localhost:8787/api/nope'), bound);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.deepEqual(await response.json(), { error: 'Not found' });
});

test('mutations reject cross-origin requests and missing JSON content types', async () => {
  const { env } = makeEnv();
  const bound = withAssets(env);
  const crossOrigin = await worker.fetch(
    api('POST', '/api/auth/request-link', {
      body: { name: 'A', email: 'a@example.test' },
      origin: 'https://evil.example',
    }),
    bound,
  );
  assert.equal(crossOrigin.status, 403);
  assert.deepEqual(await crossOrigin.json(), { error: 'Cross-origin request blocked' });

  const noContentType = await worker.fetch(
    new Request('http://localhost:8787/api/auth/request-link', {
      method: 'POST',
      headers: { Origin: 'http://localhost:8787' },
      body: '{}',
    }),
    bound,
  );
  assert.equal(noContentType.status, 415);
  assert.deepEqual(await noContentType.json(), { error: 'Expected a JSON request' });

  const wrongMethod = await worker.fetch(api('GET', '/api/auth/request-link'), bound);
  assert.equal(wrongMethod.status, 405);
});

test('full signup, magic-link session, export, and logout work through the Worker', async () => {
  const { env, emails } = makeEnv();
  const bound = withAssets(env);

  const requested = await worker.fetch(
    api('POST', '/api/auth/request-link', {
      body: { name: 'Worker User', email: 'worker@example.test' },
    }),
    bound,
  );
  assert.equal(requested.status, 200);
  assert.equal(emails.length, 1);
  const link = emails[0].text.match(/https?:\/\/\S+/)?.[0];
  assert.ok(link);

  const verified = await worker.fetch(new Request(link), bound);
  assert.equal(verified.status, 302);
  assert.equal(verified.headers.get('location'), '/home.html');
  const cookie = (verified.headers.get('set-cookie') || '').match(/rc_session=[^;]+/)?.[0];
  assert.ok(cookie);

  const me = await worker.fetch(api('GET', '/api/me', { cookie }), bound);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.email, 'worker@example.test');

  const exported = await worker.fetch(api('GET', '/api/account/export', { cookie }), bound);
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get('content-type'), 'application/zip');
  assert.ok((await exported.arrayBuffer()).byteLength > 100);

  const loggedOut = await worker.fetch(api('POST', '/api/auth/logout', { cookie, body: {} }), bound);
  assert.equal(loggedOut.status, 200);
  const after = await worker.fetch(api('GET', '/api/me', { cookie }), bound);
  assert.equal(after.status, 401);
});

test('scheduled cleanup runs through ctx.waitUntil', async () => {
  const { env } = makeEnv();
  const user = await createUser(env, { email: 'cron@example.test' });
  const old = Date.now() - 60_000;
  await env.DB.prepare(
    'INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  )
    .bind('expired_before_cron', user.id, old, old)
    .run();
  let work;
  worker.scheduled({}, env, { waitUntil: (promise) => (work = promise) });
  await work;
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id = 'expired_before_cron'").first();
  assert.equal(row.n, 0);
});
