import assert from 'node:assert/strict';
import test from 'node:test';
import { zipStore } from '../src/zip.js';

import { readZip } from './helpers/zip.js';

test('zipStore writes a valid stored archive with directories and UTF-8 names', () => {
  const archive = zipStore([
    { name: 'README.txt', data: 'hello\n' },
    { name: 'studies/01 Réti/01 Chapter/01 Line.pgn', data: '[Event "x"]\n\n1. Nf3 *\n' },
  ]);
  const files = readZip(archive);
  assert.equal(new TextDecoder().decode(files.get('README.txt')), 'hello\n');
  assert.match(new TextDecoder().decode(files.get('studies/01 Réti/01 Chapter/01 Line.pgn')), /1\. Nf3/);
});
