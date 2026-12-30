(() => {
  let worker = null;
  let pending = null;
  let activePanel = null;
  let seq = 0;
  const handlers = new Set();

  function currentPvs() {
    return activePanel?.querySelector('[data-engine-pvs]') || null;
  }

  function setMessage(pvs, text) {
    if (!pvs) return;
    const line = document.createElement('div');
    line.className = 'engine-line';
    line.textContent = text;
    pvs.replaceChildren(line);
  }

  function disable() {
    worker?.terminate();
    worker = null;
    if (pending) {
      const current = pending;
      pending = null;
      current.resolve(null);
      for (const waiter of current.waiters) waiter();
    }
    handlers.clear();
  }

  function send(command) {
    worker?.postMessage(command);
  }

  function waitFor(test, timeout = 15000) {
    return new Promise((resolve) => {
      const finish = (ok) => {
        clearTimeout(timer);
        handlers.delete(handler);
        resolve(ok);
      };
      const handler = (line) => {
        if (test(line)) finish(true);
      };
      const timer = setTimeout(() => finish(false), timeout);
      handlers.add(handler);
    });
  }

  function handleLine(line) {
    for (const handler of [...handlers]) handler(line);
    if (line.startsWith('info ') && pending && line.includes(' score ')) {
      const info = parseInfo(line);
      if (info) {
        pending.info = info;
        pending.lines.set(info.multipv || 1, info);
      }
    }
    if (line.startsWith('bestmove') && pending) {
      const current = pending;
      pending = null;
      const best = line.split(/\s+/)[1];
      const lines = [...current.lines.values()].sort((a, b) => (a.multipv || 1) - (b.multipv || 1));
      const primary = lines[0] || current.info;
      const result = primary ? { ...primary, best, lines } : { best, scoreCp: null, mate: null, pv: [], lines: [] };
      current.resolve(result);
      for (const waiter of current.waiters) waiter();
    }
  }

  async function enable() {
    if (worker) return true;
    worker = new Worker('/stockfish/stockfish.js');
    worker.onmessage = (event) => {
      const text = typeof event.data === 'string' ? event.data : event.data?.data ?? '';
      for (const line of String(text).split('\n')) {
        if (line) handleLine(line.trim());
      }
    };
    worker.onerror = () => {
      setMessage(currentPvs(), 'Could not load Stockfish.');
      disable();
    };
    send('uci');
    if (!(await waitFor((line) => line === 'uciok'))) {
      setMessage(currentPvs(), 'Could not load Stockfish.');
      disable();
      return false;
    }
    send('setoption name UCI_AnalyseMode value true');
    send('setoption name MultiPV value 3');
    send('isready');
    if (!(await waitFor((line) => line === 'readyok'))) {
      setMessage(currentPvs(), 'Could not load Stockfish.');
      disable();
      return false;
    }
    return true;
  }

  async function analyze(fen, depth = 12) {
    if (pending) {
      const previous = pending;
      send('stop');
      const stopped = await Promise.race([
        new Promise((resolve) => previous.waiters.push(() => resolve(true))),
        new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
      ]);
      if (!stopped) {
        disable();
        return null;
      }
    }
    if (!worker) return null;
    return new Promise((resolve) => {
      pending = { resolve, info: null, lines: new Map(), waiters: [] };
      send(`position fen ${fen}`);
      send(`go depth ${depth}`);
    });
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

  function whiteScore(line, black) {
    const sign = black ? -1 : 1;
    return {
      cp: line.scoreCp === null ? null : line.scoreCp * sign,
      mate: line.mate === null ? null : line.mate * sign,
    };
  }

  function evalLabel(line, black) {
    const { cp, mate } = whiteScore(line, black);
    if (mate !== null) return mate > 0 ? `+M${mate}` : `-M${Math.abs(mate)}`;
    const value = (cp ?? 0) / 100;
    return `${value >= 0 ? '+' : ''}${value.toFixed(2)}`;
  }

  function evalStep(line, black) {
    const { cp, mate } = whiteScore(line, black);
    if (mate !== null) return mate > 0 ? 10 : 0;
    const percent = 100 / (1 + Math.exp(-0.00368208 * (cp ?? 0)));
    return Math.min(10, Math.max(0, Math.round(percent / 10)));
  }

  function updateEval(line, black) {
    if (!line) return;
    const fill = document.querySelector('[data-eval-fill]');
    if (fill) fill.className = `eval-fill is-${evalStep(line, black)}`;
    const text = document.querySelector('[data-eval-label]');
    if (text) text.textContent = evalLabel(line, black);
  }

  async function convertLines(fen, lines, fallback) {
    if (!lines.some((moves) => moves.length)) return lines;
    try {
      const response = await fetch('/api/engine/san', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fen, lines }),
      });
      if (!response.ok) throw new Error('san request failed');
      const data = await response.json();
      const converted = Array.isArray(data.lines) ? data.lines : [];
      return lines.map((moves, index) => {
        const san = Array.isArray(converted[index]) ? converted[index] : [];
        return moves.map((uci, i) => san[i] || fallback[uci] || uci);
      });
    } catch {
      return lines.map((moves) => moves.map((uci) => fallback[uci] || uci));
    }
  }

  function render(pvs, fen, lines, pvUci, pvSan) {
    const parts = fen.split(/\s+/);
    const black = parts[1] === 'b';
    const startMove = Number(parts[5]) || 1;
    const form = document.createElement('form');
    form.method = 'post';
    form.action = activePanel.dataset.action || location.pathname;
    for (const [name, value] of [
      ['action', 'engine'],
      ['flip', activePanel.dataset.flip || ''],
      ['engine', '1'],
    ]) {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = value;
      form.append(input);
    }

    let topLine = null;
    let rendered = 0;
    for (let index = 0; index < lines.length; index++) {
      const moves = pvUci[index] || [];
      if (!moves.length) continue;
      const line = lines[index];
      if (!topLine) topLine = line;
      const row = document.createElement('div');
      row.className = rendered === 0 ? 'engine-pv is-top' : 'engine-pv';
      const label = document.createElement('span');
      label.className = 'engine-pv-eval';
      label.textContent = evalLabel(line, black);
      const lineMoves = document.createElement('div');
      lineMoves.className = 'engine-pv-moves';
      const san = pvSan[index] || moves;
      let moveNo = startMove;
      let blackMove = black;
      for (let i = 0; i < moves.length; i++) {
        if (!blackMove) {
          const no = document.createElement('span');
          no.className = 'pv-no';
          no.textContent = `${moveNo}.`;
          lineMoves.append(no);
        } else if (i === 0) {
          const no = document.createElement('span');
          no.className = 'pv-no';
          no.textContent = `${moveNo}…`;
          lineMoves.append(no);
        }
        const text = san[i] || moves[i];
        if (i === 0) {
          const button = document.createElement('button');
          button.className = 'pv-move';
          button.type = 'submit';
          button.name = 'uci';
          button.value = moves[0];
          button.title = `Play ${text}`;
          button.textContent = text;
          lineMoves.append(button);
        } else {
          const span = document.createElement('span');
          span.className = 'pv-move-text';
          span.textContent = text;
          lineMoves.append(span);
        }
        if (blackMove) moveNo++;
        blackMove = !blackMove;
      }
      row.append(label, lineMoves);
      form.append(row);
      rendered++;
    }

    if (!rendered) {
      setMessage(pvs, 'No move available in this position.');
      return;
    }
    pvs.replaceChildren(form);

    updateEval(topLine, black);
  }

  async function run(localSeq, context) {
    setMessage(context.pvs, 'Loading Stockfish…');
    if (!(await enable())) return;
    if (localSeq !== seq) return;
    setMessage(context.pvs, 'Analysing…');
    const result = await analyze(context.fen);
    if (localSeq !== seq) return;
    if (!result) {
      setMessage(context.pvs, 'Could not analyse this position.');
      return;
    }
    const lines = result.lines?.length ? result.lines : result.pv?.length ? [result] : [];
    const black = context.fen.split(/\s+/)[1] === 'b';
    updateEval(lines.find((line) => line.pv?.length) || lines[0], black);
    const pvUci = lines.map((line) => (line.pv || []).slice(0, 8));
    const pvSan = await convertLines(context.fen, pvUci, context.sans);
    if (localSeq !== seq) return;
    render(context.pvs, context.fen, lines, pvUci, pvSan);
  }

  function init() {
    const panel = document.querySelector('[data-engine-panel]');
    activePanel = panel;
    const localSeq = ++seq;
    if (!panel) {
      disable();
      return;
    }
    const pvs = panel.querySelector('[data-engine-pvs]');
    const fen = document.querySelector('.board')?.dataset.fen || '';
    let sans = {};
    try {
      sans = JSON.parse(panel.dataset.sans || '{}');
    } catch {
      sans = {};
    }
    if (!fen) {
      setMessage(pvs, 'No position to analyse.');
      return;
    }
    run(localSeq, { pvs, fen, sans });
  }

  window.RcEngine = { init };
  window.addEventListener('pagehide', () => disable());
  init();
})();
