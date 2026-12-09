import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const publicDir = new URL('../public/', import.meta.url).pathname;
const htmlFiles = readdirSync(publicDir).filter((file) => file.endsWith('.html'));

test('static HTML has no inline scripts or event handlers', () => {
  for (const file of htmlFiles) {
    const html = readFileSync(join(publicDir, file), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, `${file} has an inline script`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${file} has an inline event handler`);
    assert.doesNotMatch(html, /\sstyle\s*=/i, `${file} has an inline style`);
  }
});

test('every internal HTML link and asset resolves to a public file', () => {
  for (const file of htmlFiles) {
    const html = readFileSync(join(publicDir, file), 'utf8');
    for (const match of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
      const value = match[1];
      if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/api/')) continue;
      const path = value.split(/[?#]/, 1)[0];
      const target = path === '/' ? '/index.html' : path;
      assert.ok(existsSync(join(publicDir, target)), `${file} links to missing ${value}`);
    }
  }
});

test('security headers keep the important CSP directives', () => {
  const headers = readFileSync(join(publicDir, '_headers'), 'utf8');
  assert.match(headers, /Content-Security-Policy:.*default-src 'self'/);
  assert.match(headers, /object-src 'none'/);
  assert.match(headers, /base-uri 'none'/);
  assert.match(headers, /frame-ancestors 'none'/);
  assert.match(headers, /form-action 'self'/);
  assert.match(headers, /X-Frame-Options: DENY/);
  assert.match(headers, /X-Content-Type-Options: nosniff/);
});
