import { fsrs, generatorParameters, createEmptyCard, Rating } from 'ts-fsrs';

export const RATING_KEYS = ['again', 'hard', 'good', 'easy'];
const RATING_VALUES = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
};

export const scheduler = fsrs(
  generatorParameters({
    request_retention: 0.9,
    maximum_interval: 36500,
    enable_fuzz: false,
    // Lines are reviewed once they are learned; day-scale intervals suit a
    // training queue better than Anki's same-day learning steps.
    enable_short_term: false,
  }),
);

function emptyCard(now) {
  const card = createEmptyCard(new Date(now));
  return {
    due: card.due,
    stability: card.stability,
    difficulty: card.difficulty,
    elapsed_days: card.elapsed_days,
    scheduled_days: card.scheduled_days,
    learning_steps: card.learning_steps,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
    last_review: card.last_review,
  };
}

export function cardFromRow(row, now = Date.now()) {
  if (!row || row.phase === 'learning' || row.last_review_at == null) return emptyCard(now);
  return {
    due: new Date(row.due_at ?? now),
    stability: row.stability ?? 0,
    difficulty: row.difficulty ?? 0,
    elapsed_days: 0,
    scheduled_days: row.scheduled_days ?? 0,
    learning_steps: row.learning_steps ?? 0,
    reps: row.reps ?? 0,
    lapses: row.lapses ?? 0,
    state: row.state ?? 0,
    last_review: new Date(row.last_review_at),
  };
}

export function intervalLabel(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 31) return `${days}d`;
  const months = Math.round(days / 30.4);
  if (months < 12) return `${months}mo`;
  return `${Math.round(days / 36.5) / 10}y`;
}

export function previews(row, now = Date.now()) {
  const card = cardFromRow(row, now);
  const result = scheduler.repeat(card, new Date(now));
  const out = {};
  for (const key of RATING_KEYS) {
    const item = result[RATING_VALUES[key]];
    out[key] = {
      label: intervalLabel(item.card.due.getTime() - now),
      dueAt: item.card.due.getTime(),
    };
  }
  return out;
}

export function rateCard(row, ratingKey, now = Date.now()) {
  const grade = RATING_VALUES[ratingKey];
  if (!grade) throw new Error('Unknown rating');
  const card = cardFromRow(row, now);
  const item = scheduler.next(card, new Date(now), grade);
  return {
    state: item.card.state,
    stability: item.card.stability,
    difficulty: item.card.difficulty,
    due_at: item.card.due.getTime(),
    last_review_at: now,
    reps: item.card.reps,
    lapses: item.card.lapses,
    learning_steps: item.card.learning_steps,
    scheduled_days: item.card.scheduled_days,
    last_rating: grade,
    log: {
      rating: item.log.rating,
      state: item.log.state,
      elapsed_days: item.log.elapsed_days,
      scheduled_days: item.log.scheduled_days,
    },
  };
}
