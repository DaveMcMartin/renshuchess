import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HttpError,
  appOrigin,
  b64urlToBytes,
  bytesToB64url,
  cleanText,
  clientIp,
  escapeHtml,
  getCookie,
  hexToBytes,
  isEmail,
  json,
  makeCookie,
  parseCookies,
  readJson,
  requireMethod,
  sessionCookieName,
  sha256hex,
} from '../src/util.js';

test('json sets JSON, no-store, status, and custom headers', async () => {
  const response = json({ ok: true }, 201, { 'X-Test': 'yes' });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-test'), 'yes');
  assert.deepEqual(await response.json(), { ok: true });
});

test('readJson accepts objects and rejects malformed or non-object bodies', async () => {
  assert.deepEqual(await readJson(new Request('http://x', { method: 'POST', body: '{"a":1}' })), { a: 1 });
  await assert.rejects(() => readJson(new Request('http://x', { method: 'POST', body: 'not json' })), {
    status: 400,
  });
  await assert.rejects(() => readJson(new Request('http://x', { method: 'POST', body: '[]' })), { status: 400 });
  await assert.rejects(() => readJson(new Request('http://x', { method: 'POST', body: 'null' })), { status: 400 });
  await assert.rejects(
    () =>
      readJson({
        headers: new Headers({ 'Content-Length': '2000001' }),
        json: async () => ({}),
      }),
    { status: 413 },
  );
});

test('base64url and hex helpers round-trip bytes', () => {
  const bytes = Uint8Array.from([0, 1, 2, 253, 254, 255]);
  assert.deepEqual(b64urlToBytes(bytesToB64url(bytes)), bytes);
  assert.deepEqual(hexToBytes('0001fdff'), Uint8Array.from([0, 1, 253, 255]));
});

test('sha256hex hashes deterministic input', async () => {
  assert.equal(
    await sha256hex('hello'),
    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
  );
});

test('cookie helpers parse first values and build secure local/production cookies', () => {
  assert.deepEqual(parseCookies('a=1; b=2; a=3'), { a: '1', b: '2' });
  const request = new Request('http://localhost:8787/', { headers: { Cookie: 'a=1; b=2' } });
  assert.equal(getCookie(request, 'b'), '2');
  assert.equal(getCookie(request, 'missing'), null);
  const cookie = makeCookie(request, 'rc_session', 'token', { maxAge: 60 });
  assert.match(cookie, /^rc_session=token;/);
  assert.match(cookie, /Max-Age=60/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.doesNotMatch(cookie, /Secure/);
  const https = makeCookie(new Request('https://example.test/'), '__Host-rc_session', 'token');
  assert.match(https, /Secure/);
  assert.equal(sessionCookieName(new Request('https://example.test/')), '__Host-rc_session');
  assert.equal(sessionCookieName(new Request('http://localhost:8787/')), 'rc_session');
});

test('cleanText trims, enforces required and length, and rejects non-strings', () => {
  assert.equal(cleanText('  hello  ', 10), 'hello');
  assert.equal(cleanText(null, 10), '');
  assert.throws(() => cleanText('', 10, { required: true }), { status: 400 });
  assert.throws(() => cleanText('toolong', 3), { status: 400 });
  assert.throws(() => cleanText(42, 10), { status: 400 });
});

test('isEmail accepts normal addresses and rejects malformed ones', () => {
  assert.equal(isEmail('a@example.com'), true);
  assert.equal(isEmail('a+tag@sub.example.co.uk'), true);
  assert.equal(isEmail('missing-at.example.com'), false);
  assert.equal(isEmail('a@b'), false);
  assert.equal(isEmail(null), false);
});

test('escapeHtml escapes all HTML-significant characters', () => {
  assert.equal(escapeHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
});

test('clientIp prefers the Cloudflare header and falls back to local', () => {
  assert.equal(clientIp(new Request('http://x', { headers: { 'CF-Connecting-IP': '203.0.113.4' } })), '203.0.113.4');
  assert.equal(clientIp(new Request('http://x')), 'local');
});

test('appOrigin uses localhost Host headers and ignores other Host values', () => {
  assert.equal(
    appOrigin(new Request('http://localhost:8787/', { headers: { Host: 'localhost:8787' } })),
    'http://localhost:8787',
  );
  assert.equal(appOrigin(new Request('https://renshuchess.example/path')), 'https://renshuchess.example');
  assert.equal(
    appOrigin(new Request('https://renshuchess.example/path', { headers: { Host: 'evil.example' } })),
    'https://renshuchess.example',
  );
});

test('requireMethod throws a 405 HttpError for the wrong method', () => {
  assert.throws(() => requireMethod(new Request('http://x'), 'POST'), (error) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 405);
    return true;
  });
});
