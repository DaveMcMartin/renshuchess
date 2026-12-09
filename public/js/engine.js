export class Engine {
  constructor() {
    this.worker = null;
    this.handlers = new Set();
    this.pending = null;
    this.enabled = false;
  }

  async enable() {
    if (this.worker) return;
    this.worker = new Worker('/stockfish/stockfish.js');
    this.worker.onmessage = (event) => {
      const text = typeof event.data === 'string' ? event.data : event.data?.data ?? '';
      for (const line of String(text).split('\n')) {
        if (line) this.#handleLine(line.trim());
      }
    };
    this.worker.onerror = () => {
      this.disable();
      this.pending?.resolve(null);
      this.pending = null;
    };
    this.enabled = true;
    this.#send('uci');
    await this.#waitFor((line) => line === 'uciok');
    this.#send('setoption name UCI_AnalyseMode value true');
    this.#send('setoption name MultiPV value 3');
    this.#send('isready');
    await this.#waitFor((line) => line === 'readyok');
  }

  disable() {
    this.worker?.terminate();
    this.worker = null;
    this.enabled = false;
    this.pending?.resolve(null);
    this.pending = null;
    this.handlers.clear();
  }

  #send(command) {
    this.worker?.postMessage(command);
  }

  #waitFor(test) {
    return new Promise((resolve) => {
      const handler = (line) => {
        if (test(line)) {
          this.handlers.delete(handler);
          resolve(line);
        }
      };
      this.handlers.add(handler);
    });
  }

  #handleLine(line) {
    for (const handler of this.handlers) handler(line);
    if (line.startsWith('info ') && this.pending && line.includes(' score ')) {
      const info = parseInfo(line);
      if (info) {
        this.pending.info = info;
        this.pending.lines.set(info.multipv || 1, info);
      }
    }
    if (line.startsWith('bestmove') && this.pending) {
      const best = line.split(/\s+/)[1];
      const lines = [...this.pending.lines.values()].sort((a, b) => (a.multipv || 1) - (b.multipv || 1));
      const primary = lines[0] || this.pending.info;
      const result = primary ? { ...primary, best, lines } : { best, scoreCp: null, mate: null, pv: [], lines: [] };
      this.pending.resolve(result);
      this.pending = null;
    }
  }

  async analyze(fen, depth = 14) {
    if (!this.worker) await this.enable();
    this.#send('stop');
    if (this.pending) {
      this.pending.resolve(null);
      this.pending = null;
    }
    return new Promise((resolve) => {
      this.pending = { resolve, info: null, lines: new Map() };
      this.#send(`position fen ${fen}`);
      this.#send(`go depth ${depth}`);
    });
  }
}

function parseInfo(line) {
  const tokens = line.split(/\s+/);
  let scoreCp = null;
  let mate = null;
  let multipv = 1;
  let pv = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === 'score') {
      if (tokens[i + 1] === 'cp') scoreCp = Number(tokens[i + 2]);
      if (tokens[i + 1] === 'mate') mate = Number(tokens[i + 2]);
    }
    if (tokens[i] === 'multipv') multipv = Number(tokens[i + 1]) || 1;
    if (tokens[i] === 'pv') {
      pv = tokens.slice(i + 1);
      break;
    }
  }
  if (scoreCp === null && mate === null) return null;
  return { scoreCp, mate, multipv, pv };
}
