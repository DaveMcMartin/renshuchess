import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.document = { addEventListener() {} };
const { esc, fmtDate, fmtDue, icon, loadingPanel, setBusy, emptyState } = await import('../public/js/ui.js');

test('esc escapes HTML-significant characters', () => {
  assert.equal(esc('<b class="x">&\'</b>'), '&lt;b class=&quot;x&quot;&gt;&amp;&#39;&lt;/b&gt;');
});

test('fmtDue formats missing, overdue, and future dates', () => {
  assert.equal(fmtDue(null), 'Not scheduled');
  assert.equal(fmtDue(Date.now() - 2 * 60_000), '2 min overdue');
  assert.equal(fmtDue(Date.now() + 3 * 86_400_000), 'in 3 days');
});

test('fmtDate returns an empty string for missing timestamps', () => {
  assert.equal(fmtDate(null), '');
  assert.match(fmtDate(Date.UTC(2026, 11, 9)), /2026/);
});

test('icon returns an SVG and loading/empty states escape their text', () => {
  assert.match(icon('plus'), /<svg class="icon"/);
  assert.match(icon('unknown'), /<svg class="icon"/);
  assert.match(loadingPanel('<x>'), /&lt;x&gt;/);
  const empty = emptyState({ title: '<title>', body: '<body>', action: '<a>action</a>' });
  assert.match(empty, /&lt;title&gt;/);
  assert.match(empty, /&lt;body&gt;/);
  assert.match(empty, /<a>action<\/a>/);
});

test('setBusy toggles the label, disabled state, and busy class', () => {
  const classes = new Set();
  const button = {
    innerHTML: 'Save',
    textContent: '',
    disabled: false,
    dataset: {},
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
    },
  };
  setBusy(button, true);
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'One moment…');
  assert.equal(button.dataset.label, 'Save');
  assert.equal(classes.has('is-busy'), true);
  setBusy(button, false);
  assert.equal(button.disabled, false);
  assert.equal(button.innerHTML, 'Save');
  assert.equal(classes.has('is-busy'), false);
});
