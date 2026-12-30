(() => {
  const scrollKey = `rc:scroll:${location.pathname}`;
  const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const activeDrags = new Map();
  const initializedBoards = new WeakSet();
  let navSeq = 0;
  let busy = false;
  let suppressClick = false;
  let suppressTimer = null;

  // Restore scroll after a full-page fallback navigation.
  try {
    const savedScroll = sessionStorage.getItem(scrollKey);
    if (savedScroll !== null) {
      sessionStorage.removeItem(scrollKey);
      const y = Number(savedScroll);
      if (Number.isFinite(y) && y > 0) {
        history.scrollRestoration = 'manual';
        requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo(0, y)));
      }
    }
  } catch {
    // Storage can be unavailable in private modes; scrolling is optional.
  }

  window.addEventListener('pointerup', (event) => {
    const cancel = activeDrags.get(event.pointerId);
    if (!cancel) return;
    activeDrags.delete(event.pointerId);
    cancel();
  });
  window.addEventListener('pointercancel', (event) => {
    const cancel = activeDrags.get(event.pointerId);
    if (!cancel) return;
    activeDrags.delete(event.pointerId);
    cancel();
  });

  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (!shouldIntercept(form)) {
      try {
        sessionStorage.setItem(scrollKey, String(window.scrollY));
      } catch {
        // Storage can be unavailable in private modes; scrolling is optional.
      }
      return;
    }
    event.preventDefault();
    const options = form._rcOptions || {};
    delete form._rcOptions;
    if (busy) return;
    submitForm(form, event.submitter, options);
  });

  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest('a[href]');
    if (!link || link.target || link.hasAttribute('download')) return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || url.pathname !== location.pathname) return;
    event.preventDefault();
    if (busy) return;
    navigate(url.href);
  });

  function shouldIntercept(form) {
    const method = (form.getAttribute('method') || 'get').toLowerCase();
    if (method !== 'get' && method !== 'post') return false;
    if (form.target && form.target !== '_self') return false;
    const action = new URL(form.getAttribute('action') || location.href, location.href);
    return action.origin === location.origin && action.pathname === location.pathname;
  }

  function formParams(form, submitter) {
    const data = new FormData(form);
    const params = new URLSearchParams();
    for (const [key, value] of data) {
      if (typeof value === 'string') params.append(key, value);
    }
    if (submitter?.name) params.append(submitter.name, submitter.value ?? '');
    return params;
  }

  function moveSans() {
    return [...document.querySelectorAll('.move-list .move-san, .notes .note-san')].map((el) => el.textContent);
  }

  function captureSoundState(params) {
    if (!['play', 'move', 'engine', 'hint'].includes(params.get('action'))) return null;
    return { fen: document.querySelector('.board')?.dataset.fen || '', sans: moveSans() };
  }

  // Compare server-rendered state so navigation and rejected board moves stay silent.
  function playMoveSounds(state) {
    if (!state?.fen) return;
    const board = document.querySelector('.board');
    if (!board || board.dataset.fen === state.fen) return;
    const sans = moveSans();
    if (sans.length <= state.sans.length || state.sans.some((san, index) => san !== sans[index])) return;
    for (const san of sans.slice(state.sans.length)) {
      try {
        window.RcSound?.playMoveSound(san);
      } catch {
        // Sound is optional and must not interrupt navigation.
      }
    }
  }

  async function submitForm(form, submitter, options = {}) {
    busy = true;
    const seq = ++navSeq;
    const method = (form.getAttribute('method') || 'get').toLowerCase();
    const action = new URL(form.getAttribute('action') || location.href, location.href);
    const params = formParams(form, submitter);
    const soundState = method === 'post' ? captureSoundState(params) : null;
    try {
      let response;
      if (method === 'get') {
        action.search = params.toString();
        response = await fetch(action.href, { credentials: 'same-origin' });
      } else {
        response = await fetch(action.href, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: params.toString(),
        });
      }
      if (seq !== navSeq) return;
      const finalUrl = new URL(response.url || action.href, location.href);
      if (!response.ok || finalUrl.origin !== location.origin || finalUrl.pathname !== location.pathname) {
        window.location.assign(finalUrl.href);
        return;
      }
      const html = await response.text();
      if (seq !== navSeq) return;
      const doc = new DOMParser().parseFromString(html, 'text/html');
      applyDocument(doc, finalUrl.href, { ...options, soundState });
    } catch {
      action.search = params.toString();
      window.location.assign(action.href);
    } finally {
      if (seq === navSeq) busy = false;
    }
  }

  async function navigate(url, options = {}) {
    busy = true;
    const seq = ++navSeq;
    try {
      const response = await fetch(url, { credentials: 'same-origin' });
      if (seq !== navSeq) return;
      const finalUrl = new URL(response.url || url, location.href);
      if (!response.ok || finalUrl.origin !== location.origin || finalUrl.pathname !== location.pathname) {
        window.location.assign(finalUrl.href);
        return;
      }
      const html = await response.text();
      if (seq !== navSeq) return;
      const doc = new DOMParser().parseFromString(html, 'text/html');
      applyDocument(doc, finalUrl.href, options);
    } catch {
      window.location.assign(url);
    } finally {
      if (seq === navSeq) busy = false;
    }
  }

  function captureBoard() {
    const board = document.querySelector('.board');
    if (!board) return null;
    const squares = new Map();
    for (const el of board.querySelectorAll('.sq[data-square]')) {
      squares.set(el.dataset.square, {
        rect: el.getBoundingClientRect(),
        piece: el.querySelector('.piece')?.getAttribute('src') || '',
      });
    }
    return {
      fen: board.dataset.fen || '',
      whiteBottom: board.dataset.whiteBottom || '',
      squares,
    };
  }

  function morphNode(from, to) {
    if (from.nodeType !== to.nodeType) return to;
    if (from.nodeType === 3 || from.nodeType === 8) {
      if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
      return from;
    }
    if (from.nodeType !== 1 || from.tagName !== to.tagName) return to;
    for (const attr of [...from.attributes]) {
      if (!to.hasAttribute(attr.name)) from.removeAttribute(attr.name);
    }
    for (const attr of [...to.attributes]) {
      if (from.getAttribute(attr.name) !== attr.value) from.setAttribute(attr.name, attr.value);
    }
    if (from instanceof HTMLInputElement) {
      if (from.type === 'checkbox' || from.type === 'radio') {
        from.checked = to.hasAttribute('checked');
      } else if (from.type !== 'file' && from.value !== to.value) {
        if (from.type === 'hidden' || from !== document.activeElement) from.value = to.value;
      }
    } else if (from instanceof HTMLTextAreaElement) {
      if (from.value !== to.value && from !== document.activeElement) from.value = to.value;
    } else if (from instanceof HTMLSelectElement) {
      if (from.value !== to.value) from.value = to.value;
    }
    const oldChildren = [...from.childNodes];
    const newChildren = [...to.childNodes];
    const count = Math.max(oldChildren.length, newChildren.length);
    for (let i = 0; i < count; i++) {
      const oldChild = oldChildren[i];
      const newChild = newChildren[i];
      if (!oldChild) {
        from.appendChild(newChild);
      } else if (!newChild) {
        from.removeChild(oldChild);
      } else {
        const merged = morphNode(oldChild, newChild);
        if (merged !== oldChild) from.replaceChild(merged, oldChild);
      }
    }
    return from;
  }

  function applyDocument(doc, url, options = {}) {
    const currentMain = document.querySelector('main.page');
    const newMain = doc.querySelector('main.page');
    if (!currentMain || !newMain) {
      window.location.assign(url);
      return;
    }
    const oldBoard = options.skipAnimation ? null : captureBoard();
    const currentModals = document.querySelector('#modal-root');
    const newModals = doc.querySelector('#modal-root');
    morphNode(currentMain, newMain);
    if (currentModals && newModals) {
      morphNode(currentModals, newModals);
    } else if (currentModals && !newModals) {
      currentModals.remove();
    } else if (!currentModals && newModals) {
      currentMain.after(newModals);
    }
    document.title = doc.title;
    const finalUrl = new URL(url, location.href);
    history.replaceState(null, '', `${finalUrl.pathname}${finalUrl.search}${finalUrl.hash}`);
    window.RcBoard?.sync();
    window.RcBoard?.init();
    window.RcEngine?.init();
    if (oldBoard && !options.skipAnimation) animateLastMove(oldBoard);
    playMoveSounds(options.soundState);
  }

  function animateLastMove(oldBoard) {
    if (reducedMotion()) return;
    const board = document.querySelector('.board');
    if (!board) return;
    if (oldBoard.fen === board.dataset.fen) return;
    if (oldBoard.whiteBottom !== board.dataset.whiteBottom) return;
    const from = board.dataset.lastFrom || '';
    const to = board.dataset.lastTo || '';
    if (!from || !to) return;
    const oldFrom = oldBoard.squares.get(from);
    const oldTo = oldBoard.squares.get(to);
    if (!oldFrom?.piece) return;
    const fromEl = board.querySelector(`.sq[data-square="${from}"]`);
    const toEl = board.querySelector(`.sq[data-square="${to}"]`);
    const piece = toEl?.querySelector('.piece');
    if (!piece || fromEl?.querySelector('.piece')) return;
    const pieceSrc = piece.getAttribute('src') || '';
    if (oldTo?.piece === pieceSrc) return;
    const rect = toEl.getBoundingClientRect();
    const dx = oldFrom.rect.left - rect.left;
    const dy = oldFrom.rect.top - rect.top;
    if (!dx && !dy) return;
    piece.animate?.(
      [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }],
      { duration: 220, easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)' },
    );
  }

  window.RcBoard = {
    init: initBoards,
    sync() {
      for (const board of document.querySelectorAll('.board.is-interactive')) {
        board.dispatchEvent(new Event('rc:sync'));
      }
    },
  };
  initBoards();

  function initBoards() {
    for (const board of document.querySelectorAll('.board.is-interactive')) {
      if (initializedBoards.has(board)) continue;
      initializedBoards.add(board);
      const form = board.closest('form');
      if (form) initBoard(board, form);
    }
  }

  function initBoard(board, form) {
    const selInput = form.querySelector('input[name="sel"]');
    let selected = board.querySelector('.sq.is-selected')?.dataset.square || null;
    let drag = null;
    let snapping = false;

    board.addEventListener('rc:sync', () => {
      selected = board.querySelector('.sq.is-selected')?.dataset.square || null;
      drag = null;
      snapping = false;
    });

    function squareEl(name) {
      return board.querySelector(`.sq[data-square="${name}"]`);
    }

    function targetsOf(name) {
      const raw = squareEl(name)?.dataset.targets || '';
      return raw.split(' ').filter(Boolean);
    }

    function clearSelection() {
      selected = null;
      for (const el of board.querySelectorAll('.sq.is-selected, .sq.is-target, .sq.is-capture, .sq.is-drag-over')) {
        el.classList.remove('is-selected', 'is-target', 'is-capture', 'is-drag-over');
      }
    }

    function showSelection(from) {
      clearSelection();
      selected = from;
      squareEl(from)?.classList.add('is-selected');
      for (const name of targetsOf(from)) {
        const target = squareEl(name);
        if (!target) continue;
        target.classList.add(target.querySelector('.piece') ? 'is-capture' : 'is-target');
      }
    }

    function previewMove(from, to, animate) {
      const fromEl = squareEl(from);
      const toEl = squareEl(to);
      const piece = fromEl?.querySelector('.piece');
      if (!piece || !toEl) return;
      if (piece.getAttribute('src')?.endsWith('P.svg') && (to.endsWith('1') || to.endsWith('8'))) return;
      const before = fromEl.getBoundingClientRect();
      toEl.querySelector('.piece')?.remove();
      piece.classList.remove('is-drag-source');
      toEl.append(piece);
      if (!animate || reducedMotion()) return;
      const after = toEl.getBoundingClientRect();
      piece.animate?.(
        [{ transform: `translate(${before.left - after.left}px, ${before.top - after.top}px)` }, { transform: 'translate(0, 0)' }],
        { duration: 220, easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)' },
      );
    }

    function submitMove(from, to, dragged = false) {
      if (selInput) {
        selInput.value = from;
      } else {
        const hidden = document.createElement('input');
        hidden.type = 'hidden';
        hidden.name = 'sel';
        hidden.value = from;
        form.append(hidden);
      }
      let squareInput = form.querySelector('input[type="hidden"][name="square"]');
      if (!squareInput) {
        squareInput = document.createElement('input');
        squareInput.type = 'hidden';
        squareInput.name = 'square';
        form.append(squareInput);
      }
      squareInput.value = to;
      clearSelection();
      previewMove(from, to, !dragged);
      snapping = true;
      form._rcOptions = { skipAnimation: true };
      form.requestSubmit();
    }

    function squareAt(clientX, clientY) {
      const el = document.elementFromPoint(clientX, clientY);
      const sq = el?.closest?.('.sq');
      return sq && board.contains(sq) ? sq.dataset.square : null;
    }

    function positionGhost(clientX, clientY) {
      if (!drag?.ghost) return;
      const rect = board.getBoundingClientRect();
      const x = clientX - rect.left - drag.grabX - drag.size / 2;
      const y = clientY - rect.top - drag.grabY - drag.size / 2;
      drag.ghost.style.transform = `translate(${x}px, ${y}px)`;
    }

    function updateHover(clientX, clientY) {
      if (!drag) return;
      const square = squareAt(clientX, clientY);
      if (square === drag.hover) return;
      board.querySelector('.sq.is-drag-over')?.classList.remove('is-drag-over');
      drag.hover = square;
      if (square && targetsOf(drag.from).includes(square)) {
        squareEl(square)?.classList.add('is-drag-over');
      }
    }

    function startDrag(clientX, clientY) {
      drag.active = true;
      board.classList.add('is-dragging');
      try {
        board.setPointerCapture(drag.pointerId);
      } catch {
        // Pointer capture is best-effort; bubbling still works without it.
      }
      showSelection(drag.from);
      const ghost = document.createElement('div');
      ghost.className = 'drag-piece';
      ghost.style.width = `${drag.size}px`;
      ghost.style.height = `${drag.size}px`;
      const img = document.createElement('img');
      img.src = drag.pieceSrc;
      img.alt = '';
      img.draggable = false;
      ghost.append(img);
      board.append(ghost);
      drag.ghost = ghost;
      positionGhost(clientX, clientY);
      squareEl(drag.from)?.querySelector('.piece')?.classList.add('is-drag-source');
    }

    function removeGhost(current) {
      current.ghost?.remove();
      board.classList.remove('is-dragging');
      board.querySelector('.sq.is-drag-over')?.classList.remove('is-drag-over');
      board.querySelector('.piece.is-drag-source')?.classList.remove('is-drag-source');
    }

    function snapGhost(current, square, done) {
      const el = squareEl(square);
      if (!current.ghost || !el) {
        done();
        return;
      }
      const boardRect = board.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      const x = rect.left - boardRect.left + rect.width / 2 - current.size / 2;
      const y = rect.top - boardRect.top + rect.height / 2 - current.size / 2;
      const transform = `translate(${x}px, ${y}px)`;
      if (reducedMotion()) {
        current.ghost.style.transform = transform;
        done();
        return;
      }
      current.ghost.style.transition = 'transform 110ms ease-out';
      current.ghost.style.transform = transform;
      setTimeout(done, 115);
    }

    function cancelDrag() {
      if (!drag) return;
      const current = drag;
      drag = null;
      if (current.active) {
        removeGhost(current);
        clearSelection();
      }
    }

    board.addEventListener('contextmenu', (event) => event.preventDefault());
    board.addEventListener('dragstart', (event) => event.preventDefault());

    board.addEventListener('pointerdown', (event) => {
      suppressClick = false;
      if (suppressTimer) {
        clearTimeout(suppressTimer);
        suppressTimer = null;
      }
      if (drag || snapping || busy) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (board.querySelector('.promo')) return;
      const sq = event.target.closest('.sq');
      if (!sq || !sq.classList.contains('is-movable')) return;
      const pieceEl = sq.querySelector('.piece');
      if (!pieceEl) return;
      const boardRect = board.getBoundingClientRect();
      const pieceRect = pieceEl.getBoundingClientRect();
      drag = {
        from: sq.dataset.square,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        threshold: event.pointerType === 'touch' ? 8 : 4,
        size: boardRect.width / 8,
        grabX: event.clientX - (pieceRect.left + pieceRect.width / 2),
        grabY: event.clientY - (pieceRect.top + pieceRect.height / 2),
        pieceSrc: pieceEl.getAttribute('src'),
        active: false,
        ghost: null,
        hover: null,
      };
      activeDrags.set(event.pointerId, cancelDrag);
    });

    board.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (!drag.active) {
        if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < drag.threshold) return;
        startDrag(event.clientX, event.clientY);
      }
      event.preventDefault();
      positionGhost(event.clientX, event.clientY);
      updateHover(event.clientX, event.clientY);
    });

    board.addEventListener('pointerup', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (!drag.active) {
        drag = null;
        activeDrags.delete(event.pointerId);
        return;
      }
      event.preventDefault();
      suppressClick = true;
      if (suppressTimer) clearTimeout(suppressTimer);
      suppressTimer = setTimeout(() => {
        suppressClick = false;
        suppressTimer = null;
      }, 600);
      const current = drag;
      drag = null;
      activeDrags.delete(event.pointerId);
      try {
        board.releasePointerCapture(event.pointerId);
      } catch {
        // The pointer may already be released.
      }
      const to = squareAt(event.clientX, event.clientY);
      if (to && targetsOf(current.from).includes(to)) {
        submitMove(current.from, to, true);
        snapGhost(current, to, () => {
          current.ghost?.remove();
          board.classList.remove('is-dragging');
        });
        return;
      }
      snapping = true;
      snapGhost(current, current.from, () => {
        snapping = false;
        removeGhost(current);
        if (to !== current.from) clearSelection();
      });
    });

    board.addEventListener('pointercancel', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      activeDrags.delete(event.pointerId);
      cancelDrag();
    });

    board.addEventListener('click', (event) => {
      if (suppressClick) {
        event.preventDefault();
        return;
      }
      if (event.target.closest('.promo')) {
        if (snapping || busy) event.preventDefault();
        return;
      }
      if (snapping || busy) {
        event.preventDefault();
        return;
      }
      const sq = event.target.closest('.sq');
      if (!sq) return;
      event.preventDefault();
      const square = sq.dataset.square;
      if (!square) return;
      if (selected) {
        const from = selected;
        if (square === from) {
          clearSelection();
          return;
        }
        if (targetsOf(from).includes(square)) {
          submitMove(from, square);
          return;
        }
        if (sq.classList.contains('is-movable')) {
          showSelection(square);
          return;
        }
        clearSelection();
        return;
      }
      if (sq.classList.contains('is-movable')) showSelection(square);
    });
  }
})();
