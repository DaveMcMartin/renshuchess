import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../public/js/engine.js';

class FakeWorker {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.terminated = false;
    FakeWorker.last = this;
  }

  postMessage(command) {
    this.sent.push(command);
    if (command === 'uci') setTimeout(() => this.onmessage?.({ data: 'uciok' }), 0);
    if (command === 'isready') setTimeout(() => this.onmessage?.({ data: 'readyok' }), 0);
    if (command.startsWith('go')) {
      setTimeout(() => {
        this.onmessage?.({
          data: 'info depth 12 seldepth 14 multipv 1 score cp 35 nodes 100 pv e2e4 e7e5',
        });
        this.onmessage?.({
          data: 'info depth 12 seldepth 14 multipv 2 score cp 20 nodes 100 pv d2d4 d7d5',
        });
        this.onmessage?.({ data: 'bestmove e2e4' });
      }, 0);
    }
  }

  terminate() {
    this.terminated = true;
  }
}

test('Engine drives UCI, parses MultiPV results, and terminates cleanly', async () => {
  const originalWorker = globalThis.Worker;
  globalThis.Worker = FakeWorker;
  try {
    const engine = new Engine();
    await engine.enable();
    assert.equal(FakeWorker.last.url, '/stockfish/stockfish.js');
    assert.ok(FakeWorker.last.sent.includes('uci'));
    assert.ok(FakeWorker.last.sent.includes('setoption name MultiPV value 3'));

    const result = await engine.analyze('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 12);
    assert.equal(result.best, 'e2e4');
    assert.equal(result.scoreCp, 35);
    assert.equal(result.lines.length, 2);
    assert.deepEqual(result.lines[0].pv, ['e2e4', 'e7e5']);
    assert.deepEqual(result.lines[1].pv, ['d2d4', 'd7d5']);

    engine.disable();
    assert.equal(FakeWorker.last.terminated, true);
  } finally {
    globalThis.Worker = originalWorker;
  }
});
