import assert from 'node:assert/strict';
import test from 'node:test';
import { createChapter, createLine, createStudy, reviewCard, updateLine } from '../src/api.js';
import { deleteAccount, exportAccount } from '../src/account.js';
import { createSession, createUser, request } from './helpers/auth.js';
import { makeEnv } from './helpers/d1.js';
import { readZip, text } from './helpers/zip.js';

async function setup() {
  const { env } = makeEnv();
  const user = await createUser(env, { email: 'export@example.test', name: 'Export User' });
  const token = await createSession(env, user.id);
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO passkeys (id, user_id, credential_id, public_key, counter, transports, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind('pk_export', user.id, 'credential_export', 'public_key_export', 7, '["internal"]', now, now)
    .run();
  await env.DB.prepare(
    'INSERT INTO magic_tokens (id, user_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  )
    .bind('magic_export', user.id, user.email, now, now + 60_000)
    .run();
  await env.DB.prepare(
    'INSERT INTO webauthn_challenges (challenge, user_id, kind, expires_at) VALUES (?, ?, ?, ?)',
  )
    .bind('challenge_export', user.id, 'register', now + 60_000)
    .run();
  await env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)")
    .bind(`link-email:${user.email}`, now)
    .run();

  const study = await createStudy(
    env,
    request('POST', '/api/studies', { token, body: { title: '=2+2', description: 'Export study' } }),
  ).then((r) => r.json()).then((r) => r.study);
  const chapter = await createChapter(
    env,
    request('POST', `/api/studies/${study.id}/chapters`, { token, body: { title: 'Chapter/One' } }),
    study.id,
  ).then((r) => r.json()).then((r) => r.chapter);
  const line = await createLine(
    env,
    request('POST', `/api/chapters/${chapter.id}/lines`, { token, body: { title: 'Line:One', side: 'white' } }),
    chapter.id,
  ).then((r) => r.json()).then((r) => r.line);
  await updateLine(
    env,
    request('PUT', `/api/lines/${line.id}`, {
      token,
      body: { moves: [{ uci: 'e2e4', comment: 'King pawn' }, { uci: 'e7e5', comment: '' }] },
    }),
    line.id,
  );
  await reviewCard(env, request('POST', `/api/train/${line.id}/review`, { token, body: { rating: 'good' } }), line.id);
  return { env, user, token, study, chapter, line };
}

test('exportAccount produces a ZIP with content and excludes sign-in secrets', async () => {
  const { env, token, user } = await setup();
  const response = await exportAccount(env, request('GET', '/api/account/export', { token }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/zip');
  assert.match(response.headers.get('content-disposition') || '', /renshuchess-export-\d{4}-\d{2}-\d{2}\.zip/);

  const files = readZip(new Uint8Array(await response.arrayBuffer()));
  assert.deepEqual(
    [...files.keys()].sort(),
    [
      'README.txt',
      'account.csv',
      'chapters.csv',
      'lines.csv',
      'passkeys.csv',
      'reviews.csv',
      'studies.csv',
      'studies/01 =2+2/01 Chapter-One/01 Line-One.pgn',
    ].sort(),
  );
  assert.equal(files.has('sessions.csv'), false);
  assert.equal(files.has('magic_tokens.csv'), false);
  assert.equal(files.has('webauthn_challenges.csv'), false);

  const accountCsv = text(files, 'account.csv');
  assert.match(accountCsv, /"name","email"/);
  assert.doesNotMatch(accountCsv, /webauthn_user_id|credential_export|public_key_export/);
  assert.match(text(files, 'passkeys.csv'), /"created_at","last_used_at"/);
  assert.doesNotMatch(text(files, 'passkeys.csv'), /credential_export|public_key_export/);
  assert.match(text(files, 'studies.csv'), /"'=2\+2"/);
  assert.match(text(files, 'lines.csv'), /"e2e4"/);
  assert.match(text(files, 'reviews.csv'), /"good"|"3"/);
  assert.match(text(files, 'README.txt'), new RegExp(user.email));
  assert.doesNotMatch(text(files, 'README.txt'), /sessions.csv|magic_tokens.csv|webauthn_challenges.csv/);

  const pgn = text(files, 'studies/01 =2+2/01 Chapter-One/01 Line-One.pgn');
  assert.match(pgn, /\[Event "=2\+2 \/ Chapter\/One"\]/);
  assert.match(pgn, /1\. e4 \{King pawn\} e5 \*/);
});

test('deleteAccount removes every user-owned row and clears the session', async () => {
  const { env, token, user } = await setup();
  const response = await deleteAccount(env, request('DELETE', '/api/account', { token }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie') || '', /Max-Age=0/);

  const row = await env.DB.prepare(
    `SELECT
      (SELECT COUNT(*) FROM users WHERE id = ?) AS users,
      (SELECT COUNT(*) FROM sessions WHERE user_id = ?) AS sessions,
      (SELECT COUNT(*) FROM passkeys WHERE user_id = ?) AS passkeys,
      (SELECT COUNT(*) FROM magic_tokens WHERE user_id = ?) AS magic,
      (SELECT COUNT(*) FROM webauthn_challenges WHERE user_id = ?) AS challenges,
      (SELECT COUNT(*) FROM studies WHERE user_id = ?) AS studies,
      (SELECT COUNT(*) FROM chapters c JOIN studies s ON s.id = c.study_id WHERE s.user_id = ?) AS chapters,
      (SELECT COUNT(*) FROM lines l JOIN chapters c ON c.id = l.chapter_id JOIN studies s ON s.id = c.study_id WHERE s.user_id = ?) AS lines,
      (SELECT COUNT(*) FROM cards WHERE user_id = ?) AS cards,
      (SELECT COUNT(*) FROM reviews WHERE user_id = ?) AS reviews,
      (SELECT COUNT(*) FROM rate_limits WHERE key = ?) AS limits`,
  )
    .bind(
      user.id,
      user.id,
      user.id,
      user.id,
      user.id,
      user.id,
      user.id,
      user.id,
      user.id,
      user.id,
      `link-email:${user.email}`,
    )
    .first();
  assert.deepEqual(
    { ...row },
    { users: 0, sessions: 0, passkeys: 0, magic: 0, challenges: 0, studies: 0, chapters: 0, lines: 0, cards: 0, reviews: 0, limits: 0 },
  );
});

test('account endpoints reject unauthenticated requests', async () => {
  const { env } = makeEnv();
  await assert.rejects(() => exportAccount(env, request('GET', '/api/account/export')), { status: 401 });
  await assert.rejects(() => deleteAccount(env, request('DELETE', '/api/account')), { status: 401 });
});
