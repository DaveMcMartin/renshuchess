import { randomHex, randomToken, sha256hex } from '../../src/util.js';

export async function createUser(env, { id = `usr_${randomHex(6)}`, name = 'Test User', email = 'user@example.test' } = {}) {
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO users (id, name, email, email_verified_at, webauthn_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(id, name, email, now, randomHex(16), now)
    .run();
  return { id, name, email };
}

export async function createSession(env, userId) {
  const token = randomToken(32);
  const now = Date.now();
  await env.DB.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256hex(token), userId, now, now + 60_000)
    .run();
  return token;
}

export function request(method, path, { token, body, origin = 'http://localhost:8787', headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  if (origin) finalHeaders.Origin = origin;
  if (token) finalHeaders.Cookie = `rc_session=${token}`;
  return new Request(`http://localhost:8787${path}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
