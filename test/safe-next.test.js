import assert from 'node:assert/strict';
import test from 'node:test';

test('safeNext keeps local paths and rejects open-redirect tricks', async () => {
  globalThis.location = { origin: 'https://renshuchess.test' };
  const { safeNext } = await import('../public/js/session.js');
  assert.equal(safeNext('/study.html?id=1'), '/study.html?id=1');
  assert.equal(safeNext('/home.html?x=1#top'), '/home.html?x=1#top');
  assert.equal(safeNext('//evil.example'), '/home.html');
  assert.equal(safeNext('/\\evil.example'), '/home.html');
  assert.equal(safeNext('https://evil.example'), '/home.html');
  assert.equal(safeNext(null), '/home.html');
  assert.equal(safeNext('/\\evil.example', '/login.html'), '/login.html');
});
