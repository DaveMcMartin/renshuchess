import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { sendMagicLink } from './email.js';
import {
  HttpError,
  appOrigin,
  b64urlToBytes,
  bytesToB64url,
  cleanText,
  clientIp,
  getCookie,
  hexToBytes,
  isEmail,
  json,
  makeCookie,
  randomHex,
  randomToken,
  readJson,
  requireMethod,
  sessionCookieName,
  sha256hex,
} from './util.js';

const SESSION_SECONDS = 60 * 60 * 24 * 30;
const MAGIC_SECONDS = 60 * 15;
const MAX_PASSKEYS = 10;

export async function rateLimit(env, key, limit, windowMs) {
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN window_start = excluded.window_start THEN count + 1 ELSE 1 END,
       window_start = excluded.window_start
     RETURNING count`,
  )
    .bind(key, windowStart)
    .first();
  return (row?.count ?? 99) <= limit;
}

async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET) {
    if (env.TURNSTILE_SITE_KEY) throw new HttpError(500, 'Captcha is not configured correctly');
    return true;
  }
  if (typeof token !== 'string' || !token) throw new HttpError(400, 'Please complete the captcha');
  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip && ip !== 'local') body.set('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body,
  });
  const data = await res.json();
  if (!data.success) throw new HttpError(400, 'Captcha verification failed, please try again');
}

async function createSession(env, request, userId) {
  const token = randomToken(32);
  const now = Date.now();
  await env.DB.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256hex(token), userId, now, now + SESSION_SECONDS * 1000)
    .run();
  return makeCookie(request, sessionCookieName(request), token, { maxAge: SESSION_SECONDS });
}

export function clearSessionCookie(request) {
  return makeCookie(request, sessionCookieName(request), '', { maxAge: 0 });
}

function challengeCookieName(request) {
  return appOrigin(request).startsWith('https:') ? '__Host-rc_pk' : 'rc_pk';
}

function challengeCookie(request, challenge) {
  return makeCookie(request, challengeCookieName(request), challenge, { maxAge: 300 });
}

function clearChallengeCookie(request) {
  return makeCookie(request, challengeCookieName(request), '', { maxAge: 0 });
}

async function storeChallenge(env, challenge, userId, kind) {
  await env.DB.prepare('INSERT INTO webauthn_challenges (challenge, user_id, kind, expires_at) VALUES (?, ?, ?, ?)')
    .bind(challenge, userId, kind, Date.now() + 5 * 60 * 1000)
    .run();
}

async function takeChallenge(env, request, kind) {
  const challenge = getCookie(request, challengeCookieName(request));
  if (!challenge) throw new HttpError(400, 'This sign-in attempt expired, please try again');
  const row = await env.DB.prepare(
    'SELECT challenge, user_id, expires_at FROM webauthn_challenges WHERE challenge = ? AND kind = ?',
  )
    .bind(challenge, kind)
    .first();
  await env.DB.prepare('DELETE FROM webauthn_challenges WHERE challenge = ?').bind(challenge).run();
  if (!row || row.expires_at < Date.now()) {
    throw new HttpError(400, 'This sign-in attempt expired, please try again');
  }
  return row;
}

function sessionToken(request) {
  const hostCookie = getCookie(request, '__Host-rc_session');
  if (hostCookie) return hostCookie;
  return appOrigin(request).startsWith('http://') ? getCookie(request, 'rc_session') : null;
}

export async function currentUser(env, request) {
  const token = sessionToken(request);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT s.id AS session_id, s.expires_at, u.id, u.name, u.email, u.webauthn_user_id
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND s.expires_at > ?`,
  )
    .bind(await sha256hex(token), Date.now())
    .first();
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    webauthn_user_id: row.webauthn_user_id,
    sessionId: row.session_id,
  };
}

export async function requireUser(env, request) {
  const user = await currentUser(env, request);
  if (!user) throw new HttpError(401, 'Please sign in');
  return user;
}

function rp(request, env) {
  const url = new URL(appOrigin(request));
  return { rpID: url.hostname, origin: url.origin, rpName: env.RP_NAME || 'Renshuchess' };
}

export async function requestLink(env, request) {
  requireMethod(request, 'POST');
  const body = await readJson(request);
  const isSignup = body.name !== undefined;
  const name = isSignup ? cleanText(body.name, 50, { required: true }) : '';
  const email = cleanText(body.email, 254, { required: true }).toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email address');

  const ip = clientIp(request);
  if (!(await rateLimit(env, `link-ip:${ip}`, 10, 15 * 60 * 1000))) {
    throw new HttpError(429, 'Too many requests, please try again later');
  }
  await verifyTurnstile(env, body.turnstileToken, ip);
  if (!(await rateLimit(env, `link-email:${email}`, 3, 15 * 60 * 1000))) {
    throw new HttpError(429, 'Too many sign-in links requested, please wait a few minutes');
  }

  let user = await env.DB.prepare('SELECT id, email FROM users WHERE email = ?').bind(email).first();
  if (!user && !isSignup) {
    return json({ ok: true });
  }
  if (!user) {
    const now = Date.now();
    const id = `usr_${randomHex(10)}`;
    await env.DB.prepare(
      'INSERT INTO users (id, name, email, webauthn_user_id, created_at) VALUES (?, ?, ?, ?, ?)',
    )
      .bind(id, name, email, randomHex(16), now)
      .run();
    user = { id, email };
  }

  const token = randomToken(32);
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO magic_tokens (id, user_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(await sha256hex(token), user.id, email, now, now + MAGIC_SECONDS * 1000)
    .run();

  await sendMagicLink(env, { to: email, link: `${appOrigin(request)}/api/auth/magic?token=${encodeURIComponent(token)}` });
  return json({ ok: true });
}

export async function verifyMagicLink(env, request) {
  requireMethod(request, 'GET');
  const url = new URL(request.url);
  const token = url.searchParams.get('token') || '';
  const fail = new Response(null, { status: 302, headers: { Location: '/login.html?error=link' } });
  if (!token) return fail;

  const row = await env.DB.prepare(
    `SELECT t.id, t.user_id, t.expires_at, t.used_at, u.name
     FROM magic_tokens t JOIN users u ON u.id = t.user_id WHERE t.id = ?`,
  )
    .bind(await sha256hex(token))
    .first();
  if (!row || row.used_at || row.expires_at < Date.now()) return fail;

  const now = Date.now();
  const used = await env.DB.prepare('UPDATE magic_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL')
    .bind(now, row.id)
    .run();
  if (used.meta.changes !== 1) return fail;

  await env.DB.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?')
    .bind(now, row.user_id)
    .run();
  const cookie = await createSession(env, request, row.user_id);

  return new Response(null, {
    status: 302,
    headers: { Location: '/home.html', 'Set-Cookie': cookie, 'Cache-Control': 'no-store' },
  });
}

export async function logout(env, request) {
  requireMethod(request, 'POST');
  const token = sessionToken(request);
  if (token) {
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(await sha256hex(token)).run();
  }
  return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie(request) });
}

export async function me(env, request) {
  requireMethod(request, 'GET');
  const user = await requireUser(env, request);
  const [due, learning, passkeys] = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE user_id = ? AND phase = 'quiz' AND due_at <= ?").bind(
      user.id,
      Date.now(),
    ),
    env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE user_id = ? AND phase = 'learning'").bind(user.id),
    env.DB.prepare(
      'SELECT id, created_at AS createdAt, last_used_at AS lastUsedAt FROM passkeys WHERE user_id = ? ORDER BY created_at',
    ).bind(user.id),
  ]);
  return json({
    user: { id: user.id, name: user.name, email: user.email },
    counts: { due: due.results[0].n, learning: learning.results[0].n },
    passkeys: passkeys.results,
  });
}

export async function registerOptions(env, request) {
  requireMethod(request, 'POST');
  const user = await requireUser(env, request);
  const { rpID, rpName } = rp(request, env);
  const existing = await env.DB.prepare(
    'SELECT credential_id AS credentialId, transports FROM passkeys WHERE user_id = ?',
  )
    .bind(user.id)
    .all();
  if (existing.results.length >= MAX_PASSKEYS) {
    throw new HttpError(400, 'You already have the maximum number of passkeys');
  }
  const opts = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: user.email,
    userDisplayName: user.name,
    userID: hexToBytes(user.webauthn_user_id ?? ''),
    attestationType: 'none',
    excludeCredentials: existing.results.map((p) => ({
      id: p.credentialId,
      transports: p.transports ? JSON.parse(p.transports) : undefined,
    })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
  });
  await storeChallenge(env, opts.challenge, user.id, 'register');
  return json(opts, 200, { 'Set-Cookie': challengeCookie(request, opts.challenge) });
}

export async function registerVerify(env, request) {
  requireMethod(request, 'POST');
  const user = await requireUser(env, request);
  const body = await readJson(request);
  const challenge = await takeChallenge(env, request, 'register');
  if (challenge.user_id !== user.id) throw new HttpError(400, 'This passkey registration expired');
  const { rpID, origin } = rp(request, env);

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: false,
    });
  } catch {
    throw new HttpError(400, 'That passkey could not be registered, please try again');
  }
  if (!verification.verified) throw new HttpError(400, 'That passkey could not be registered, please try again');

  const info = verification.registrationInfo;
  const id = `pk_${randomHex(10)}`;
  try {
    await env.DB.prepare(
      `INSERT INTO passkeys (id, user_id, credential_id, public_key, counter, transports, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        user.id,
        info.credential.id,
        bytesToB64url(info.credential.publicKey),
        info.credential.counter,
        JSON.stringify(body.response?.response?.transports || []),
        Date.now(),
        Date.now(),
      )
      .run();
  } catch {
    throw new HttpError(400, 'This passkey is already registered');
  }
  return json({ ok: true }, 200, { 'Set-Cookie': clearChallengeCookie(request) });
}

export async function loginOptions(env, request) {
  requireMethod(request, 'POST');
  const ip = clientIp(request);
  if (!(await rateLimit(env, `pk-login:${ip}`, 30, 15 * 60 * 1000))) {
    throw new HttpError(429, 'Too many attempts, please try again later');
  }
  const { rpID } = rp(request, env);
  const opts = await generateAuthenticationOptions({ rpID, userVerification: 'preferred' });
  await storeChallenge(env, opts.challenge, null, 'login');
  return json(opts, 200, { 'Set-Cookie': challengeCookie(request, opts.challenge) });
}

export async function loginVerify(env, request) {
  requireMethod(request, 'POST');
  const body = await readJson(request);
  if (!body.response?.id) throw new HttpError(400, 'Invalid passkey response');
  const challenge = await takeChallenge(env, request, 'login');
  const row = await env.DB.prepare(
    `SELECT p.id, p.user_id, p.credential_id, p.public_key, p.counter, p.transports
     FROM passkeys p WHERE p.credential_id = ?`,
  )
    .bind(body.response.id)
    .first();
  if (!row) throw new HttpError(401, 'That passkey is not registered');
  const { rpID, origin } = rp(request, env);

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: row.credential_id,
        publicKey: b64urlToBytes(row.public_key),
        counter: row.counter,
        transports: row.transports ? JSON.parse(row.transports) : undefined,
      },
      requireUserVerification: false,
    });
  } catch {
    throw new HttpError(401, 'That passkey could not be verified');
  }
  if (!verification.verified) throw new HttpError(401, 'That passkey could not be verified');

  await env.DB.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?')
    .bind(verification.authenticationInfo.newCounter, Date.now(), row.id)
    .run();
  const cookie = await createSession(env, request, row.user_id);
  const response = json({ ok: true });
  response.headers.append('Set-Cookie', cookie);
  response.headers.append('Set-Cookie', clearChallengeCookie(request));
  return response;
}

export async function removePasskey(env, request, passkeyId) {
  requireMethod(request, 'DELETE');
  const user = await requireUser(env, request);
  const res = await env.DB.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').bind(passkeyId, user.id).run();
  if (res.meta.changes !== 1) throw new HttpError(404, 'Passkey not found');
  return json({ ok: true });
}

export async function cleanup(env) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM magic_tokens WHERE expires_at <= ? OR used_at IS NOT NULL').bind(now),
    env.DB.prepare('DELETE FROM webauthn_challenges WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM rate_limits WHERE window_start <= ?').bind(now - 24 * 60 * 60 * 1000),
    env.DB.prepare('DELETE FROM users WHERE email_verified_at IS NULL AND created_at <= ?').bind(
      now - 7 * 24 * 60 * 60 * 1000,
    ),
  ]);
}
