import { createBoard } from '../board.js';
import { getMe } from '../session.js';

const DEMO_FEN = 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 4 4';

async function main() {
  const me = await getMe().catch(() => null);
  if (me) {
    for (const el of document.querySelectorAll('[data-when-anon]')) el.hidden = true;
    for (const el of document.querySelectorAll('[data-when-auth]')) el.hidden = false;
  }

  createBoard(document.querySelector('#hero-board'), { fen: DEMO_FEN, interactive: false, decorative: true });
  createBoard(document.querySelector('#why-board'), {
    fen: 'r2qkb1r/ppp2ppp/2npbn2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQK2R w KQkq - 0 6',
    orientation: 'black',
    interactive: false,
    decorative: true,
  });
}

main();
