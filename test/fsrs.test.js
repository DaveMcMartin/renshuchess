import test from 'node:test';
import assert from 'node:assert/strict';
import { previews, rateCard } from '../src/fsrs.js';

const DAY = 86_400_000;
const learning = { phase: 'learning', due_at: null, last_review_at: null };

test('previews cover every rating with increasing intervals', () => {
  const now = Date.now();
  const result = previews(learning, now);
  for (const key of ['again', 'hard', 'good', 'easy']) {
    assert.ok(result[key].dueAt > now, `${key} should be in the future`);
  }
  assert.ok(result.easy.dueAt > result.good.dueAt);
  assert.ok(result.good.dueAt > result.hard.dueAt);
});

test('first quiz moves a learning card into the quiz schedule', () => {
  const now = Date.now();
  const next = rateCard(learning, 'good', now);
  assert.ok(next.due_at > now);
  assert.equal(next.reps, 1);
  assert.ok(next.stability > 0);
  assert.ok(next.difficulty >= 1);
});

test('a good review after the due date pushes the interval out', () => {
  const start = Date.now();
  const first = rateCard(learning, 'good', start);
  const row = { ...first, phase: 'quiz' };
  const second = rateCard(row, 'good', start + 10 * DAY);
  assert.ok(second.due_at - (start + 10 * DAY) > first.due_at - start);
});

test('again brings a mature card back quickly', () => {
  const now = Date.now();
  const first = rateCard(learning, 'good', now);
  const row = { ...first, phase: 'quiz' };
  const later = rateCard(row, 'good', now + 30 * DAY);
  const missed = rateCard({ ...row, ...later, phase: 'quiz' }, 'again', now + 31 * DAY);
  assert.ok(missed.due_at - (now + 31 * DAY) <= 2 * DAY);
  assert.ok(missed.due_at - (now + 31 * DAY) < later.due_at - (now + 30 * DAY));
});

test('intervalLabel uses readable units', async () => {
  const { intervalLabel } = await import('../src/fsrs.js');
  assert.equal(intervalLabel(30_000), '1m');
  assert.equal(intervalLabel(3 * 3_600_000), '3h');
  assert.equal(intervalLabel(2 * DAY), '2d');
  assert.equal(intervalLabel(60 * DAY), '2mo');
});

test('rateCard rejects unknown ratings', () => {
  assert.throws(() => rateCard(learning, 'impossible'), /Unknown rating/);
});
