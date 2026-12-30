// Move, capture, and check sounds from the Lichess "sfx" set by Enigmahack.
// AGPLv3+. Source: https://github.com/lichess-org/lila/tree/master/public/sound/sfx
(() => {
  const sounds = Object.fromEntries(
    ['move', 'capture', 'check'].map((name) => [name, new Audio(`/sounds/${name}.mp3`)]),
  );

  function playMoveSound(san = '') {
    const name = /[+#]/.test(san) ? 'check' : san.includes('x') ? 'capture' : 'move';
    // A fresh clone lets quick consecutive moves overlap instead of cutting each other off.
    const audio = sounds[name].cloneNode();
    audio.volume = 0.65;
    audio.play().catch(() => {});
  }

  window.RcSound = { playMoveSound };
})();
