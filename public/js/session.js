import { api } from './api.js';

let cached;
let loading = null;

export async function getMe({ force = false } = {}) {
  if (force) {
    cached = undefined;
    loading = null;
  }
  if (cached !== undefined) return cached;
  if (!loading) {
    loading = api
      .get('/api/me')
      .then((me) => {
        cached = me;
        return me;
      })
      .catch((error) => {
        if (error.status === 401) {
          cached = null;
          return null;
        }
        throw error;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
}

export function setMe(me) {
  cached = me;
}

export function clearMe() {
  cached = null;
  loading = null;
}

export async function requireUser() {
  const me = await getMe();
  if (!me) {
    const next = location.pathname + location.search;
    location.assign(`/login.html?next=${encodeURIComponent(next)}`);
    return new Promise(() => {});
  }
  return me;
}

export function safeNext(value, fallback = '/home.html') {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\')
  ) {
    return fallback;
  }
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin ? `${url.pathname}${url.search}${url.hash}` : fallback;
  } catch {
    return fallback;
  }
}
