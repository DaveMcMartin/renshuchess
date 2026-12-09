import {
  cleanup,
  loginOptions,
  loginVerify,
  logout,
  me,
  registerOptions,
  registerVerify,
  removePasskey,
  requestLink,
  verifyMagicLink,
} from './auth.js';
import {
  createChapter,
  createLine,
  createStudy,
  deleteChapter,
  deleteLine,
  deleteStudy,
  getLine,
  getStudy,
  home,
  listStudies,
  reviewCard,
  updateChapter,
  updateLine,
  updateStudy,
} from './api.js';
import { deleteAccount, exportAccount } from './account.js';
import { HttpError, appOrigin, json } from './util.js';

const API_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/config' && method === 'GET') {
    return json({
      turnstileSiteKey: env.TURNSTILE_SITE_KEY || '',
      rpName: env.RP_NAME || 'Renshuchess',
    });
  }
  if (path === '/api/auth/request-link') return requestLink(env, request);
  if (path === '/api/auth/magic') return verifyMagicLink(env, request);
  if (path === '/api/auth/logout') return logout(env, request);
  if (path === '/api/auth/passkey/register/options') return registerOptions(env, request);
  if (path === '/api/auth/passkey/register/verify') return registerVerify(env, request);
  if (path === '/api/auth/passkey/login/options') return loginOptions(env, request);
  if (path === '/api/auth/passkey/login/verify') return loginVerify(env, request);
  if (path === '/api/me') return me(env, request);
  if (path === '/api/account/export') return exportAccount(env, request);
  if (path === '/api/account') return deleteAccount(env, request);
  if (path === '/api/home') return home(env, request);
  if (path === '/api/studies') {
    if (method === 'GET') return listStudies(env, request);
    if (method === 'POST') return createStudy(env, request);
  }

  let match = path.match(/^\/api\/auth\/passkeys\/([A-Za-z0-9_]+)$/);
  if (match) return removePasskey(env, request, match[1]);

  match = path.match(/^\/api\/studies\/([A-Za-z0-9_]+)$/);
  if (match) {
    if (method === 'GET') return getStudy(env, request, match[1]);
    if (method === 'PATCH') return updateStudy(env, request, match[1]);
    if (method === 'DELETE') return deleteStudy(env, request, match[1]);
  }

  match = path.match(/^\/api\/studies\/([A-Za-z0-9_]+)\/chapters$/);
  if (match) return createChapter(env, request, match[1]);

  match = path.match(/^\/api\/chapters\/([A-Za-z0-9_]+)$/);
  if (match) {
    if (method === 'PATCH') return updateChapter(env, request, match[1]);
    if (method === 'DELETE') return deleteChapter(env, request, match[1]);
  }

  match = path.match(/^\/api\/chapters\/([A-Za-z0-9_]+)\/lines$/);
  if (match) return createLine(env, request, match[1]);

  match = path.match(/^\/api\/lines\/([A-Za-z0-9_]+)$/);
  if (match) {
    if (method === 'GET') return getLine(env, request, match[1]);
    if (method === 'PUT') return updateLine(env, request, match[1]);
    if (method === 'DELETE') return deleteLine(env, request, match[1]);
  }

  match = path.match(/^\/api\/train\/([A-Za-z0-9_]+)$/);
  if (match) return getLine(env, request, match[1]);

  match = path.match(/^\/api\/train\/([A-Za-z0-9_]+)\/review$/);
  if (match) return reviewCard(env, request, match[1]);

  throw new HttpError(404, 'Not found');
}

function isMutation(method) {
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!url.pathname.startsWith('/api/')) {
      if (url.pathname === '/') {
        return env.ASSETS.fetch(new Request(new URL('/index.html', request.url), request));
      }
      return env.ASSETS.fetch(request);
    }

    try {
      if (isMutation(request.method)) {
        const origin = request.headers.get('Origin');
        const expected = env.APP_ORIGIN || appOrigin(request);
        if (origin && origin !== expected) {
          return json({ error: 'Cross-origin request blocked' }, 403);
        }
        if (['POST', 'PUT', 'PATCH'].includes(request.method)) {
          const type = request.headers.get('Content-Type') || '';
          if (!type.includes('application/json')) {
            return json({ error: 'Expected a JSON request' }, 415);
          }
        }
      }
      const response = await route(request, env);
      for (const [key, value] of Object.entries(API_HEADERS)) response.headers.set(key, value);
      return response;
    } catch (error) {
      if (error instanceof HttpError) {
        return json({ error: error.message }, error.status, { ...API_HEADERS });
      }
      console.error(error);
      return json({ error: 'Something went wrong' }, 500, { ...API_HEADERS });
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(cleanup(env));
  },
};
