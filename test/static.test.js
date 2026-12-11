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

const internalPages = [
  '404.html',
  'editor.html',
  'home.html',
  'login.html',
  'settings.html',
  'signup.html',
  'studies.html',
  'study.html',
  'train.html',
];

test('internal pages are noindex and public pages are indexable', () => {
  for (const file of internalPages) {
    const html = readFileSync(join(publicDir, file), 'utf8');
    assert.match(html, /<meta name="robots" content="noindex, nofollow"/, `${file} is indexable`);
  }
  for (const file of ['index.html', 'privacy.html', 'terms.html']) {
    const html = readFileSync(join(publicDir, file), 'utf8');
    assert.match(html, /<meta name="robots" content="index, follow"/, `${file} is not indexable`);
  }
});

test('sponsorship points at GitHub Sponsors', () => {
  const funding = readFileSync(new URL('../.github/FUNDING.yml', import.meta.url), 'utf8');
  assert.match(funding, /^github:\s*DaveMcMartin\s*$/m);
  const sponsor = 'https://github.com/sponsors/DaveMcMartin';
  const pages = [
    'index.html',
    'privacy.html',
    'terms.html',
    'login.html',
    'signup.html',
    'home.html',
    'studies.html',
    'study.html',
    'editor.html',
    'train.html',
    'settings.html',
  ];
  for (const file of pages) {
    const html = readFileSync(join(publicDir, file), 'utf8');
    assert.ok(html.includes(sponsor), `${file} is missing the sponsor link`);
  }
  const settings = readFileSync(join(publicDir, 'settings.html'), 'utf8');
  assert.match(settings, /development time and the infrastructure/);
  const landing = readFileSync(join(publicDir, 'index.html'), 'utf8');
  assert.match(landing, /id="sponsor"/);
});

test('landing page has canonical, Open Graph, and Twitter metadata', () => {
  const html = readFileSync(join(publicDir, 'index.html'), 'utf8');
  assert.match(html, /<link rel="canonical" href="https:\/\/renshuchess\.davidmartins\.net\/" \/>/);
  assert.match(html, /<meta property="og:image" content="https:\/\/renshuchess\.davidmartins\.net\/og\.png" \/>/);
  assert.match(html, /<meta property="og:image:width" content="1200" \/>/);
  assert.match(html, /<meta property="og:image:height" content="630" \/>/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image" \/>/);
  const png = readFileSync(join(publicDir, 'og.png'));
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
});

test('robots.txt blocks internal pages and points at a complete sitemap', () => {
  const robots = readFileSync(join(publicDir, 'robots.txt'), 'utf8');
  assert.match(robots, /Sitemap: https:\/\/renshuchess\.davidmartins\.net\/sitemap\.xml/);
  for (const file of internalPages) {
    assert.ok(robots.includes(`Disallow: /${file}`), `robots.txt does not block ${file}`);
  }

  const sitemap = readFileSync(join(publicDir, 'sitemap.xml'), 'utf8');
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
  assert.deepEqual(locs, [
    'https://renshuchess.davidmartins.net/',
    'https://renshuchess.davidmartins.net/privacy.html',
    'https://renshuchess.davidmartins.net/terms.html',
  ]);
  for (const loc of locs) {
    const path = new URL(loc).pathname;
    const target = path === '/' ? 'index.html' : path.slice(1);
    assert.ok(existsSync(join(publicDir, target)), `sitemap points at missing ${loc}`);
  }
});
