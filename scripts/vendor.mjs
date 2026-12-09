import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = join(root, 'node_modules');

await mkdir(join(root, 'public/js/vendor'), { recursive: true });
await mkdir(join(root, 'public/stockfish'), { recursive: true });

await copyFile(join(nm, 'chess.js/dist/esm/chess.js'), join(root, 'public/js/vendor/chess.js'));

await build({
  entryPoints: [join(nm, '@simplewebauthn/browser/esm/index.js')],
  bundle: true,
  format: 'esm',
  minify: true,
  outfile: join(root, 'public/js/vendor/webauthn.js'),
});

await copyFile(
  join(nm, 'stockfish/src/stockfish-17.1-lite-single-03e3232.js'),
  join(root, 'public/stockfish/stockfish.js'),
);
await copyFile(
  join(nm, 'stockfish/src/stockfish-17.1-lite-single-03e3232.wasm'),
  join(root, 'public/stockfish/stockfish.wasm'),
);
await copyFile(join(nm, 'stockfish/Copying.txt'), join(root, 'public/stockfish/LICENSE.txt'));
await copyFile(join(nm, 'stockfish/AUTHORS'), join(root, 'public/stockfish/AUTHORS.txt'));

console.log('Vendored chess.js, SimpleWebAuthn browser, and Stockfish.');
