import { normalizeFen, normalizeMoves } from './moves.js';
import { previews, rateCard } from './fsrs.js';
import { requireUser } from './auth.js';
import { HttpError, cleanText, json, randomHex, readJson, requireMethod } from './util.js';

const SIDES = new Set(['white', 'black']);

function id(prefix) {
  return `${prefix}_${randomHex(8)}`;
}

function normalizeTitle(value, fallback) {
  const title = cleanText(value, 100);
  return title || fallback;
}

function normalizeSide(value) {
  if (!SIDES.has(value)) throw new HttpError(400, 'Choose a training side');
  return value;
}

function cardDto(row) {
  if (!row) return null;
  return {
    phase: row.phase,
    dueAt: row.due_at,
    state: row.state,
    reps: row.reps ?? 0,
    lapses: row.lapses ?? 0,
  };
}

async function ownedStudy(env, userId, studyId) {
  const row = await env.DB.prepare('SELECT id, title, description, created_at FROM studies WHERE id = ? AND user_id = ?')
    .bind(studyId, userId)
    .first();
  if (!row) throw new HttpError(404, 'Study not found');
  return row;
}

async function ownedChapter(env, userId, chapterId) {
  const row = await env.DB.prepare(
    `SELECT c.id, c.study_id, c.title FROM chapters c
     JOIN studies s ON s.id = c.study_id
     WHERE c.id = ? AND s.user_id = ?`,
  )
    .bind(chapterId, userId)
    .first();
  if (!row) throw new HttpError(404, 'Chapter not found');
  return row;
}

async function ownedLine(env, userId, lineId) {
  const row = await env.DB.prepare(
    `SELECT l.id, l.chapter_id, l.title, l.side, l.start_fen, l.moves, l.move_count,
            l.created_at, l.updated_at, c.title AS chapter_title, s.id AS study_id, s.title AS study_title
     FROM lines l
     JOIN chapters c ON c.id = l.chapter_id
     JOIN studies s ON s.id = c.study_id
     WHERE l.id = ? AND s.user_id = ?`,
  )
    .bind(lineId, userId)
    .first();
  if (!row) throw new HttpError(404, 'Line not found');
  return row;
}

async function getCard(env, userId, lineId) {
  return env.DB.prepare('SELECT * FROM cards WHERE line_id = ? AND user_id = ?').bind(lineId, userId).first();
}

function lineDto(row) {
  return {
    id: row.id,
    chapterId: row.chapter_id,
    title: row.title,
    side: row.side,
    startFen: row.start_fen,
    moves: JSON.parse(row.moves || '[]'),
    moveCount: row.move_count,
    updatedAt: row.updated_at,
  };
}

async function linePayload(env, user, lineId) {
  const row = await ownedLine(env, user.id, lineId);
  const card = await getCard(env, user.id, lineId);
  return {
    line: lineDto(row),
    chapter: { id: row.chapter_id, title: row.chapter_title },
    study: { id: row.study_id, title: row.study_title },
    card: cardDto(card),
    previews: previews(card),
  };
}

export async function listStudies(env, request) {
  requireMethod(request, 'GET');
  const user = await requireUser(env, request);
  const now = Date.now();
  const res = await env.DB.prepare(
    `SELECT s.id, s.title, s.description, s.created_at AS createdAt,
      (SELECT COUNT(*) FROM chapters c WHERE c.study_id = s.id) AS chapterCount,
      (SELECT COUNT(*) FROM lines l JOIN chapters c ON c.id = l.chapter_id WHERE c.study_id = s.id) AS lineCount,
      (SELECT COUNT(*) FROM cards cd JOIN lines l ON l.id = cd.line_id JOIN chapters c ON c.id = l.chapter_id
        WHERE c.study_id = s.id AND cd.user_id = ? AND cd.phase = 'quiz' AND cd.due_at <= ?) AS dueCount,
      (SELECT COUNT(*) FROM cards cd JOIN lines l ON l.id = cd.line_id JOIN chapters c ON c.id = l.chapter_id
        WHERE c.study_id = s.id AND cd.user_id = ? AND cd.phase = 'learning') AS newCount
     FROM studies s WHERE s.user_id = ? ORDER BY s.sort_order, s.created_at`,
  )
    .bind(user.id, now, user.id, user.id)
    .all();
  return json({ studies: res.results });
}

export async function createStudy(env, request) {
  requireMethod(request, 'POST');
  const user = await requireUser(env, request);
  const body = await readJson(request);
  const title = cleanText(body.title, 100, { required: true });
  const description = cleanText(body.description, 500);
  const now = Date.now();
  const sort = await env.DB.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM studies WHERE user_id = ?')
    .bind(user.id)
    .first();
  const studyId = id('st');
  await env.DB.prepare(
    'INSERT INTO studies (id, user_id, title, description, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(studyId, user.id, title, description, sort.n, now, now)
    .run();
  return json({ study: { id: studyId, title, description } }, 201);
}

export async function getStudy(env, request, studyId) {
  requireMethod(request, 'GET');
  const user = await requireUser(env, request);
  const study = await ownedStudy(env, user.id, studyId);
  const [chapters, lines] = await env.DB.batch([
    env.DB.prepare(
      'SELECT id, title, sort_order AS sortOrder FROM chapters WHERE study_id = ? ORDER BY sort_order, created_at',
    ).bind(studyId),
    env.DB.prepare(
      `SELECT l.id, l.title, l.side, l.move_count AS moveCount, l.updated_at AS updatedAt,
              l.chapter_id AS chapterId, cd.phase, cd.due_at AS dueAt
       FROM lines l JOIN chapters c ON c.id = l.chapter_id
       LEFT JOIN cards cd ON cd.line_id = l.id AND cd.user_id = ?
       WHERE c.study_id = ? ORDER BY l.created_at`,
    )
      .bind(user.id, studyId),
  ]);
  const grouped = chapters.results.map((chapter) => ({
    ...chapter,
    lines: lines.results.filter((line) => line.chapterId === chapter.id),
  }));
  return json({
    study: { id: study.id, title: study.title, description: study.description, createdAt: study.created_at },
    chapters: grouped,
  });
}

export async function updateStudy(env, request, studyId) {
  requireMethod(request, 'PATCH');
  const user = await requireUser(env, request);
  await ownedStudy(env, user.id, studyId);
  const body = await readJson(request);
  const title = cleanText(body.title, 100, { required: true });
  const description = cleanText(body.description, 500);
  await env.DB.prepare('UPDATE studies SET title = ?, description = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(title, description, Date.now(), studyId, user.id)
    .run();
  return json({ ok: true });
}

export async function deleteStudy(env, request, studyId) {
  requireMethod(request, 'DELETE');
  const user = await requireUser(env, request);
  const res = await env.DB.prepare('DELETE FROM studies WHERE id = ? AND user_id = ?').bind(studyId, user.id).run();
  if (res.meta.changes !== 1) throw new HttpError(404, 'Study not found');
  return json({ ok: true });
}

export async function createChapter(env, request, studyId) {
  requireMethod(request, 'POST');
  const user = await requireUser(env, request);
  await ownedStudy(env, user.id, studyId);
  const body = await readJson(request);
  const title = cleanText(body.title, 100, { required: true });
  const sort = await env.DB.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM chapters WHERE study_id = ?')
    .bind(studyId)
    .first();
  const chapterId = id('ch');
  await env.DB.prepare('INSERT INTO chapters (id, study_id, title, sort_order, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(chapterId, studyId, title, sort.n, Date.now())
    .run();
  return json({ chapter: { id: chapterId, title } }, 201);
}

export async function updateChapter(env, request, chapterId) {
  requireMethod(request, 'PATCH');
  const user = await requireUser(env, request);
  await ownedChapter(env, user.id, chapterId);
  const body = await readJson(request);
  const title = cleanText(body.title, 100, { required: true });
  await env.DB.prepare('UPDATE chapters SET title = ? WHERE id = ?').bind(title, chapterId).run();
  return json({ ok: true });
}

export async function deleteChapter(env, request, chapterId) {
  requireMethod(request, 'DELETE');
  const user = await requireUser(env, request);
  await ownedChapter(env, user.id, chapterId);
  await env.DB.prepare('DELETE FROM chapters WHERE id = ?').bind(chapterId).run();
  return json({ ok: true });
}

export async function createLine(env, request, chapterId) {
  requireMethod(request, 'POST');
  const user = await requireUser(env, request);
  const chapter = await ownedChapter(env, user.id, chapterId);
  const body = await readJson(request);
  const title = normalizeTitle(body.title, 'Untitled line');
  const side = normalizeSide(body.side || 'white');
  const startFen = normalizeFen(body.startFen);
  const now = Date.now();
  const lineId = id('ln');
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO lines (id, chapter_id, title, side, start_fen, moves, move_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(lineId, chapter.id, title, side, startFen, '[]', 0, now, now),
    env.DB.prepare(
      "INSERT INTO cards (id, user_id, line_id, phase, due_at) VALUES (?, ?, ?, 'learning', ?)",
    ).bind(id('cd'), user.id, lineId, now),
  ]);
  return json({ line: { id: lineId, title, side, startFen } }, 201);
}

export async function getLine(env, request, lineId) {
  requireMethod(request, 'GET');
  const user = await requireUser(env, request);
  return json(await linePayload(env, user, lineId));
}

export async function updateLine(env, request, lineId) {
  requireMethod(request, 'PUT');
  const user = await requireUser(env, request);
  const existing = await ownedLine(env, user.id, lineId);
  const body = await readJson(request);
  const title = normalizeTitle(body.title, existing.title);
  const side = normalizeSide(body.side || existing.side);
  const startFen = normalizeFen(body.startFen || existing.start_fen);
  const moves = normalizeMoves(startFen, body.moves);
  await env.DB.prepare(
    'UPDATE lines SET title = ?, side = ?, start_fen = ?, moves = ?, move_count = ?, updated_at = ? WHERE id = ?',
  )
    .bind(title, side, startFen, JSON.stringify(moves), moves.length, Date.now(), lineId)
    .run();
  return json(await linePayload(env, user, lineId));
}

export async function deleteLine(env, request, lineId) {
  requireMethod(request, 'DELETE');
  const user = await requireUser(env, request);
  await ownedLine(env, user.id, lineId);
  await env.DB.prepare('DELETE FROM lines WHERE id = ?').bind(lineId).run();
  return json({ ok: true });
}

export async function home(env, request) {
  requireMethod(request, 'GET');
  const user = await requireUser(env, request);
  const now = Date.now();
  const [due, fresh, dueCount, freshCount, studyCount] = await env.DB.batch([
    env.DB.prepare(
      `SELECT cd.line_id AS lineId, cd.due_at AS dueAt, l.title, l.side, l.move_count AS moveCount,
              c.id AS chapterId, c.title AS chapterTitle, s.id AS studyId, s.title AS studyTitle
       FROM cards cd JOIN lines l ON l.id = cd.line_id JOIN chapters c ON c.id = l.chapter_id
       JOIN studies s ON s.id = c.study_id
       WHERE cd.user_id = ? AND cd.phase = 'quiz' AND cd.due_at <= ?
       ORDER BY cd.due_at LIMIT 100`,
    ).bind(user.id, now),
    env.DB.prepare(
      `SELECT cd.line_id AS lineId, l.title, l.side, l.move_count AS moveCount,
              c.id AS chapterId, c.title AS chapterTitle, s.id AS studyId, s.title AS studyTitle
       FROM cards cd JOIN lines l ON l.id = cd.line_id JOIN chapters c ON c.id = l.chapter_id
       JOIN studies s ON s.id = c.study_id
       WHERE cd.user_id = ? AND cd.phase = 'learning'
       ORDER BY s.sort_order, c.sort_order, l.created_at LIMIT 100`,
    ).bind(user.id),
    env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE user_id = ? AND phase = 'quiz' AND due_at <= ?").bind(
      user.id,
      now,
    ),
    env.DB.prepare("SELECT COUNT(*) AS n FROM cards WHERE user_id = ? AND phase = 'learning'").bind(user.id),
    env.DB.prepare('SELECT COUNT(*) AS n FROM studies WHERE user_id = ?').bind(user.id),
  ]);
  return json({
    due: due.results,
    newLines: fresh.results,
    counts: {
      due: dueCount.results[0].n,
      learning: freshCount.results[0].n,
      studies: studyCount.results[0].n,
    },
  });
}

export async function reviewCard(env, request, lineId) {
  requireMethod(request, 'POST');
  const user = await requireUser(env, request);
  const body = await readJson(request);
  const rating = body.rating;
  if (!['again', 'hard', 'good', 'easy'].includes(rating)) throw new HttpError(400, 'Choose a rating');
  const row = await env.DB.prepare('SELECT * FROM cards WHERE line_id = ? AND user_id = ?').bind(lineId, user.id).first();
  if (!row) throw new HttpError(404, 'Card not found');
  const now = Date.now();
  const next = rateCard(row, rating, now);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE cards SET phase = 'quiz', state = ?, stability = ?, difficulty = ?, due_at = ?, last_review_at = ?,
       reps = ?, lapses = ?, learning_steps = ?, scheduled_days = ?, last_rating = ? WHERE id = ?`,
    ).bind(
      next.state,
      next.stability,
      next.difficulty,
      next.due_at,
      next.last_review_at,
      next.reps,
      next.lapses,
      next.learning_steps,
      next.scheduled_days,
      next.last_rating,
      row.id,
    ),
    env.DB.prepare(
      `INSERT INTO reviews (user_id, card_id, rating, reviewed_at, elapsed_days, scheduled_days, state)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(user.id, row.id, next.log.rating, now, next.log.elapsed_days, next.log.scheduled_days, next.log.state),
  ]);
  const updated = { ...row, ...next, phase: 'quiz' };
  return json({
    ok: true,
    card: { phase: 'quiz', dueAt: next.due_at, state: next.state },
    previews: previews(updated, now),
  });
}
