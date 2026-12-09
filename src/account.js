import { clearSessionCookie, requireUser } from './auth.js';
import { START_FEN } from './moves.js';
import { HttpError, json, requireMethod } from './util.js';
import { zipStore } from './zip.js';

function iso(value) {
  return value ? new Date(value).toISOString() : '';
}

export function csv(columns, rows) {
  const cell = (value) => {
    // Quoting alone does not stop spreadsheet formula execution, so neutralise
    // dangerous text cells. Numbers stay numeric.
    let text = String(value ?? '');
    if (typeof value === 'string' && /^[=+\-@\t\r\n]/.test(text.trimStart())) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  };
  return `\uFEFF${[columns, ...rows].map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`;
}

function oneLine(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function safeName(value, fallback) {
  const name = oneLine(value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/[. ]+$/g, '')
    .slice(0, 80)
    .trim();
  return name || fallback;
}

function pad(number) {
  return String(number).padStart(2, '0');
}

function pgnHeader(name, value) {
  return `[${name} "${oneLine(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"]`;
}

export function pgnForLine(line, studyTitle, chapterTitle) {
  const headers = [
    pgnHeader('Event', `${studyTitle} / ${chapterTitle}`),
    pgnHeader('Site', 'Renshuchess'),
    pgnHeader('Date', iso(line.created_at).slice(0, 10).replaceAll('-', '.')),
    pgnHeader('Round', '-'),
    pgnHeader('White', line.side === 'black' ? 'Opponent' : 'You'),
    pgnHeader('Black', line.side === 'black' ? 'You' : 'Opponent'),
    pgnHeader('Result', '*'),
    pgnHeader('Annotator', 'Renshuchess'),
    pgnHeader('X-Renshuchess-Side', line.side),
  ];
  if (line.start_fen !== START_FEN) {
    headers.push(pgnHeader('SetUp', '1'), pgnHeader('FEN', line.start_fen));
  }

  let moves = [];
  try {
    const parsed = JSON.parse(line.moves || '[]');
    if (Array.isArray(parsed)) moves = parsed;
  } catch {
    // Keep the header-only PGN if a stored move list is corrupt.
  }

  const parts = [];
  let number = Number(line.start_fen.split(' ')[5]) || 1;
  let whiteToMove = line.start_fen.split(' ')[1] !== 'b';
  for (const move of moves) {
    if (!move) continue;
    const comment = oneLine(move.comment).replace(/[{}]/g, '');
    const prefix = whiteToMove ? `${number}.` : parts.length === 0 ? `${number}...` : '';
    parts.push(`${prefix} ${move.san || move.uci}${comment ? ` {${comment}}` : ''}`.trim());
    if (!whiteToMove) number += 1;
    whiteToMove = !whiteToMove;
  }

  return `${headers.join('\n')}\n\n${parts.join(' ')}${parts.length ? ' ' : ''}*\n`;
}

function exportReadme(account, generatedAt) {
  return `Renshuchess account export
Generated: ${generatedAt}
Account: ${account.name} <${account.email}>

Files
-----
account.csv               Account profile and timestamps.
passkeys.csv              Passkey summary: creation and last-used times.
studies.csv               Studies, in display order.
chapters.csv              Chapters, in display order.
lines.csv                 Line metadata, move JSON, and FSRS card scheduling data.
reviews.csv               Every review rating and the resulting scheduling data.
studies/.../*.pgn         One PGN per line, grouped into study and chapter folders.

Notes
-----
- Times are ISO 8601 UTC.
- moves_json in lines.csv is the exact move and note data stored by Renshuchess.
- Text cells that could be read as spreadsheet formulas are prefixed with an
  apostrophe so opening a CSV cannot execute a formula. The original value is
  otherwise unchanged.
- PGN notes are written as {comments}. Braces inside a note are removed so the PGN
  stays valid; the exact note text is in lines.csv.
- No passwords are stored. Raw session and magic-link tokens are never stored.
- For safety, this export leaves out session token hashes, magic-link token hashes,
  WebAuthn challenge values, and passkey credential IDs, public keys, counters, and transport hints.
  Those are sign-in security records, not content you need to keep.
- The application source, including the database schema, is at
  https://github.com/DaveMcMartin/renshuchess
`;
}

export async function exportAccount(env, request) {
  requireMethod(request, 'GET');
  const user = await requireUser(env, request);

  const [accountRes, passkeysRes, studiesRes, chaptersRes, linesRes, reviewsRes] = await env.DB.batch([
    env.DB.prepare('SELECT id, name, email, email_verified_at, created_at FROM users WHERE id = ?').bind(user.id),
    env.DB.prepare(
      'SELECT created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at',
    ).bind(user.id),
    env.DB.prepare(
      'SELECT id, title, description, sort_order, created_at, updated_at FROM studies WHERE user_id = ? ORDER BY sort_order, created_at',
    ).bind(user.id),
    env.DB.prepare(
      `SELECT c.id, c.study_id, c.title, c.sort_order, c.created_at
       FROM chapters c JOIN studies s ON s.id = c.study_id
       WHERE s.user_id = ? ORDER BY s.sort_order, s.created_at, c.sort_order, c.created_at`,
    ).bind(user.id),
    env.DB.prepare(
      `SELECT l.id, l.title, l.side, l.start_fen, l.moves, l.move_count, l.created_at, l.updated_at,
              c.id AS chapter_id, c.title AS chapter_title, s.id AS study_id, s.title AS study_title,
              cd.phase, cd.state, cd.stability, cd.difficulty, cd.due_at, cd.last_review_at,
              cd.reps, cd.lapses, cd.learning_steps, cd.scheduled_days, cd.last_rating
       FROM lines l
       JOIN chapters c ON c.id = l.chapter_id
       JOIN studies s ON s.id = c.study_id
       LEFT JOIN cards cd ON cd.line_id = l.id AND cd.user_id = ?
       WHERE s.user_id = ?
       ORDER BY s.sort_order, s.created_at, c.sort_order, c.created_at, l.created_at`,
    ).bind(user.id, user.id),
    env.DB.prepare(
      `SELECT r.id, r.rating, r.reviewed_at, r.elapsed_days, r.scheduled_days, r.state,
              l.id AS line_id, l.title AS line_title, c.title AS chapter_title,
              s.id AS study_id, s.title AS study_title
       FROM reviews r
       JOIN cards cd ON cd.id = r.card_id
       JOIN lines l ON l.id = cd.line_id
       JOIN chapters c ON c.id = l.chapter_id
       JOIN studies s ON s.id = c.study_id
       WHERE r.user_id = ?
       ORDER BY r.reviewed_at`,
    ).bind(user.id),
  ]);

  const account = accountRes.results[0];
  if (!account) throw new HttpError(404, 'Account not found');
  const generatedAt = new Date().toISOString();

  const entries = [
    { name: 'README.txt', data: exportReadme(account, generatedAt) },
    {
      name: 'account.csv',
      data: csv(
        ['id', 'name', 'email', 'email_verified_at', 'created_at'],
        [[account.id, account.name, account.email, iso(account.email_verified_at), iso(account.created_at)]],
      ),
    },
    {
      name: 'passkeys.csv',
      data: csv(
        ['created_at', 'last_used_at'],
        passkeysRes.results.map((passkey) => [iso(passkey.created_at), iso(passkey.last_used_at)]),
      ),
    },
    {
      name: 'studies.csv',
      data: csv(
        ['id', 'title', 'description', 'sort_order', 'created_at', 'updated_at'],
        studiesRes.results.map((study) => [
          study.id,
          study.title,
          study.description,
          study.sort_order,
          iso(study.created_at),
          iso(study.updated_at),
        ]),
      ),
    },
    {
      name: 'chapters.csv',
      data: csv(
        ['id', 'study_id', 'title', 'sort_order', 'created_at'],
        chaptersRes.results.map((chapter) => [
          chapter.id,
          chapter.study_id,
          chapter.title,
          chapter.sort_order,
          iso(chapter.created_at),
        ]),
      ),
    },
    {
      name: 'lines.csv',
      data: csv(
        [
          'id',
          'study_id',
          'study_title',
          'chapter_id',
          'chapter_title',
          'title',
          'side',
          'start_fen',
          'move_count',
          'moves_json',
          'created_at',
          'updated_at',
          'phase',
          'state',
          'stability',
          'difficulty',
          'due_at',
          'last_review_at',
          'reps',
          'lapses',
          'learning_steps',
          'scheduled_days',
          'last_rating',
        ],
        linesRes.results.map((line) => [
          line.id,
          line.study_id,
          line.study_title,
          line.chapter_id,
          line.chapter_title,
          line.title,
          line.side,
          line.start_fen,
          line.move_count,
          line.moves,
          iso(line.created_at),
          iso(line.updated_at),
          line.phase,
          line.state,
          line.stability,
          line.difficulty,
          iso(line.due_at),
          iso(line.last_review_at),
          line.reps,
          line.lapses,
          line.learning_steps,
          line.scheduled_days,
          line.last_rating,
        ]),
      ),
    },
    {
      name: 'reviews.csv',
      data: csv(
        [
          'id',
          'study_id',
          'study_title',
          'chapter_title',
          'line_id',
          'line_title',
          'rating',
          'reviewed_at',
          'elapsed_days',
          'scheduled_days',
          'state',
        ],
        reviewsRes.results.map((review) => [
          review.id,
          review.study_id,
          review.study_title,
          review.chapter_title,
          review.line_id,
          review.line_title,
          review.rating,
          iso(review.reviewed_at),
          review.elapsed_days,
          review.scheduled_days,
          review.state,
        ]),
      ),
    },
  ];

  const chaptersByStudy = new Map();
  for (const chapter of chaptersRes.results) {
    if (!chaptersByStudy.has(chapter.study_id)) chaptersByStudy.set(chapter.study_id, []);
    chaptersByStudy.get(chapter.study_id).push(chapter);
  }

  const chapterFolders = new Map();
  studiesRes.results.forEach((study, index) => {
    const folder = `studies/${pad(index + 1)} ${safeName(study.title, 'Untitled study')}`;
    const chapters = chaptersByStudy.get(study.id) || [];
    chapters.forEach((chapter, chapterIndex) => {
      const chapterName = safeName(chapter.title, 'Untitled chapter');
      chapterFolders.set(chapter.id, `${folder}/${pad(chapterIndex + 1)} ${chapterName}`);
    });
  });

  const lineCounters = new Map();
  for (const line of linesRes.results) {
    const folder = chapterFolders.get(line.chapter_id);
    if (!folder) continue;
    const index = (lineCounters.get(line.chapter_id) || 0) + 1;
    lineCounters.set(line.chapter_id, index);
    const filename = `${pad(index)} ${safeName(line.title, 'Untitled line')}.pgn`;
    entries.push({
      name: `${folder}/${filename}`,
      data: pgnForLine(line, line.study_title, line.chapter_title),
    });
  }

  const zip = zipStore(entries);
  return new Response(zip, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="renshuchess-export-${generatedAt.slice(0, 10)}.zip"`,
      'Cache-Control': 'no-store',
    },
  });
}

export async function deleteAccount(env, request) {
  requireMethod(request, 'DELETE');
  const user = await requireUser(env, request);

  // Keep this list in sync with every table that stores user data.
  const results = await env.DB.batch([
    env.DB.prepare('DELETE FROM reviews WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM cards WHERE user_id = ?').bind(user.id),
    env.DB.prepare(
      'DELETE FROM lines WHERE chapter_id IN (SELECT c.id FROM chapters c JOIN studies s ON s.id = c.study_id WHERE s.user_id = ?)',
    ).bind(user.id),
    env.DB.prepare(
      'DELETE FROM chapters WHERE study_id IN (SELECT id FROM studies WHERE user_id = ?)',
    ).bind(user.id),
    env.DB.prepare('DELETE FROM studies WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM passkeys WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM magic_tokens WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM webauthn_challenges WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM rate_limits WHERE key = ?').bind(`link-email:${user.email.toLowerCase()}`),
    env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id),
  ]);

  if (results[results.length - 1]?.meta.changes !== 1) throw new HttpError(404, 'Account not found');
  return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie(request) });
}
