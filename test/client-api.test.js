import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, api } from '../public/js/api.js';

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('api.get returns JSON and sends same-origin credentials', async () => {
  let seen;
  globalThis.fetch = async (path, options) => {
    seen = { path, options };
    return Response.json({ ok: true });
  };
  assert.deepEqual(await api.get('/api/me'), { ok: true });
  assert.equal(seen.path, '/api/me');
  assert.equal(seen.options.method, 'GET');
  assert.equal(seen.options.credentials, 'same-origin');
  assert.equal(seen.options.body, undefined);
});

test('api.post sends JSON and the right headers', async () => {
  let seen;
  globalThis.fetch = async (path, options) => {
    seen = { path, options };
    return Response.json({ ok: true });
  };
  await api.post('/api/x', { title: 'Line' });
  assert.equal(seen.options.method, 'POST');
  assert.equal(seen.options.headers['Content-Type'], 'application/json');
  assert.equal(seen.options.body, '{"title":"Line"}');
  assert.equal(seen.options.credentials, 'same-origin');
});

test('api errors surface JSON messages and status codes', async () => {
  globalThis.fetch = async () => Response.json({ error: 'Nope' }, { status: 403 });
  await assert.rejects(() => api.get('/api/x'), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.message, 'Nope');
    assert.equal(error.status, 403);
    return true;
  });
});

test('non-JSON responses and network failures produce useful errors', async () => {
  globalThis.fetch = async () => new Response('bad gateway', { status: 502 });
  await assert.rejects(() => api.get('/api/x'), (error) => {
    assert.equal(error.message, 'Something went wrong');
    assert.equal(error.status, 502);
    return true;
  });

  globalThis.fetch = async () => {
    throw new Error('offline');
  };
  await assert.rejects(() => api.get('/api/x'), (error) => {
    assert.equal(error.status, 0);
    assert.match(error.message, /Network problem/);
    return true;
  });
});
