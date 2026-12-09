import assert from 'node:assert/strict';
import test from 'node:test';

const played = [];
class FakeAudio {
  constructor(src) {
    this.src = src;
  }

  cloneNode() {
    const src = this.src;
    return {
      volume: 1,
      play() {
        played.push(src);
        return Promise.resolve();
      },
    };
  }
}

globalThis.Audio = FakeAudio;
const { playMoveSound } = await import('../public/js/sound.js');

test('playMoveSound maps quiet, capture, and check sounds', () => {
  playMoveSound('Nf3');
  playMoveSound('Nxe5');
  playMoveSound('Qh5+');
  playMoveSound('O-O');
  playMoveSound('e8=Q');
  assert.deepEqual(played, [
    '/sounds/move.mp3',
    '/sounds/capture.mp3',
    '/sounds/check.mp3',
    '/sounds/move.mp3',
    '/sounds/move.mp3',
  ]);
});
