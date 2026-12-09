export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

export async function readJson(request) {
  const length = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(length) && length > 2_000_000) {
    throw new HttpError(413, 'Request body is too large');
  }
  try {
    const data = await request.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw new HttpError(400, 'Invalid request body');
  }
}

export function bytesToB64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlToBytes(value) {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export function randomToken(bytes = 32) {
  return bytesToB64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function randomHex(bytes = 16) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function hexToBytes(hex) {
  return Uint8Array.from(hex.match(/.{2}/g) || [], (h) => parseInt(h, 16));
}

export async function sha256hex(input) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key && !(key in out)) out[key] = value;
  }
  return out;
}

export function getCookie(request, name) {
  return parseCookies(request.headers.get('Cookie'))[name] || null;
}

export function makeCookie(request, name, value, options = {}) {
  const { maxAge = 60 * 60 * 24 * 30, path = '/', httpOnly = true, sameSite = 'Lax' } = options;
  const secure = appOrigin(request).startsWith('https:');
  return [
    `${name}=${value}`,
    `Path=${path}`,
    `Max-Age=${maxAge}`,
    httpOnly ? 'HttpOnly' : '',
    `SameSite=${sameSite}`,
    secure ? 'Secure' : '',
  ]
    .filter(Boolean)
    .join('; ');
}

export function sessionCookieName(request) {
  return appOrigin(request).startsWith('https:') ? '__Host-rc_session' : 'rc_session';
}

export function cleanText(value, maxLength, { required = false } = {}) {
  if (value == null) {
    if (required) throw new HttpError(400, 'This field is required');
    return '';
  }
  if (typeof value !== 'string') throw new HttpError(400, 'Invalid text field');
  const text = value.trim();
  if (required && !text) throw new HttpError(400, 'This field is required');
  if (text.length > maxLength) throw new HttpError(400, `Keep this under ${maxLength} characters`);
  return text;
}

export function isEmail(value) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || 'local';
}

export function appOrigin(request) {
  // Wrangler dev rewrites the request URL to the configured custom domain. Use the
  // incoming Host header for local development so links and WebAuthn stay on localhost.
  const host = request.headers.get('Host');
  if (host && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) {
    return `http://${host}`;
  }
  return new URL(request.url).origin;
}

export function requireMethod(request, method) {
  if (request.method !== method) throw new HttpError(405, 'Method not allowed');
}
