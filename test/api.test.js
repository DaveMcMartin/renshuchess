import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createChapter,
  createLine,
  createStudy,
  deleteChapter,
  deleteLine,
  deleteStudy,
  getLine,
  getStudy,
  home,
  listStudies,
  reviewCard,
  updateChapter,
  updateLine,
  updateStudy,
} from '../src/api.js';
import { createSession, createUser, request } from './helpers/auth.js';
import { makeEnv } from './helpers/d1.js';

async function setup() {
  const { env } = makeEnv();
  const user = await createUser(env, { email: 'api@example.test' });
  const token = await createSession(env, user.id);
  return { env, user, token };
}

async function body(response) {
  return response.json();
}

async function makeStudy(env, token, title = 'Sicilian') {
  const response = await createStudy(env, request('POST', '/api/studies', { token, body: { title } }));
  assert.equal(response.status, 201);
  return (await body(response)).study;
}

async function makeChapter(env, token, studyId, title = 'Najdorf') {
  const response = await createChapter(
    env,
    request('POST', `/api/studies/${studyId}/chapters`, { token, body: { title } }),
    studyId,
  );
  assert.equal(response.status, 201);
  return (await body(response)).chapter;
}

async function makeLine(env, token, chapterId, title = 'English Attack') {
  const response = await createLine(
    env,
    request('POST', `/api/chapters/${chapterId}/lines`, { token, body: { title } }),
    chapterId,
  );
  assert.equal(response.status, 201);
  return (await body(response)).line;
}

test('study, chapter, line, review, and home flows work end to end', async () => {
  const { env, token } = await setup();
  const study = await makeStudy(env, token);

  const list = await body(await listStudies(env, request('GET', '/api/studies', { token })));
  assert.equal(list.studies.length, 1);
  assert.equal(list.studies[0].chapterCount, 0);

  const chapter = await makeChapter(env, token, study.id);
  const line = await makeLine(env, token, chapter.id);

  const updated = await body(
    await updateLine(
      env,
      request('PUT', `/api/lines/${line.id}`, {
        token,
        body: {
          title: 'English Attack',
          side: 'black',
          moves: [
            { uci: 'e2e4', comment: 'Open the centre.' },
            { uci: 'c7c5', comment: '' },
          ],
        },
      }),
      line.id,
    ),
  );
  assert.equal(updated.line.moveCount, 2);
  assert.equal(updated.line.moves[0].san, 'e4');

  const studyDetail = await body(
    await getStudy(env, request('GET', `/api/studies/${study.id}`, { token }), study.id),
  );
  assert.equal(studyDetail.chapters.length, 1);
  assert.equal(studyDetail.chapters[0].lines[0].phase, 'learning');

  const reviewed = await body(
    await reviewCard(
      env,
      request('POST', `/api/train/${line.id}/review`, { token, body: { rating: 'good' } }),
      line.id,
    ),
  );
  assert.equal(reviewed.card.phase, 'quiz');

  const homeBody = await body(await home(env, request('GET', '/api/home', { token })));
  assert.equal(homeBody.counts.studies, 1);
  assert.equal(homeBody.counts.learning, 0);
  assert.equal(homeBody.counts.due, 0);

  const lineDetail = await body(
    await getLine(env, request('GET', `/api/lines/${line.id}`, { token }), line.id),
  );
  assert.equal(lineDetail.card.phase, 'quiz');
  assert.deepEqual(Object.keys(lineDetail.previews).sort(), ['again', 'easy', 'good', 'hard']);

  await updateChapter(
    env,
    request('PATCH', `/api/chapters/${chapter.id}`, { token, body: { title: 'Najdorf renamed' } }),
    chapter.id,
  );
  await updateStudy(
    env,
    request('PATCH', `/api/studies/${study.id}`, {
      token,
      body: { title: 'Sicilian renamed', description: 'Updated' },
    }),
    study.id,
  );
  const renamed = await body(
    await getStudy(env, request('GET', `/api/studies/${study.id}`, { token }), study.id),
  );
  assert.equal(renamed.study.title, 'Sicilian renamed');
  assert.equal(renamed.chapters[0].title, 'Najdorf renamed');
});

test('content ownership is enforced across users', async () => {
  const { env, token } = await setup();
  const other = await createUser(env, { email: 'other@example.test' });
  const otherToken = await createSession(env, other.id);

  const study = await makeStudy(env, token, 'Private');
  const chapter = await makeChapter(env, token, study.id, 'Chapter');
  const line = await makeLine(env, token, chapter.id, 'Line');

  await assert.rejects(
    () => getStudy(env, request('GET', `/api/studies/${study.id}`, { token: otherToken }), study.id),
    { status: 404 },
  );
  await assert.rejects(
    () =>
      updateStudy(
        env,
        request('PATCH', `/api/studies/${study.id}`, { token: otherToken, body: { title: 'x' } }),
        study.id,
      ),
    { status: 404 },
  );
  await assert.rejects(
    () => deleteStudy(env, request('DELETE', `/api/studies/${study.id}`, { token: otherToken }), study.id),
    { status: 404 },
  );
  await assert.rejects(
    () => getLine(env, request('GET', `/api/lines/${line.id}`, { token: otherToken }), line.id),
    { status: 404 },
  );
  await assert.rejects(
    () =>
      updateLine(
        env,
        request('PUT', `/api/lines/${line.id}`, { token: otherToken, body: { title: 'x' } }),
        line.id,
      ),
    { status: 404 },
  );
  await assert.rejects(
    () => deleteLine(env, request('DELETE', `/api/lines/${line.id}`, { token: otherToken }), line.id),
    { status: 404 },
  );
});

test('line input validation rejects invalid side, FEN, and moves', async () => {
  const { env, token } = await setup();
  const study = await makeStudy(env, token, 'Validation');
  const chapter = await makeChapter(env, token, study.id, 'Chapter');
  const line = await makeLine(env, token, chapter.id, 'Line');

  await assert.rejects(
    () =>
      createLine(
        env,
        request('POST', `/api/chapters/${chapter.id}/lines`, {
          token,
          body: { title: 'Bad side', side: 'green' },
        }),
        chapter.id,
      ),
    { status: 400 },
  );
  await assert.rejects(
    () =>
      createLine(
        env,
        request('POST', `/api/chapters/${chapter.id}/lines`, {
          token,
          body: { title: 'Bad FEN', startFen: 'nope' },
        }),
        chapter.id,
      ),
    { status: 400 },
  );
  await assert.rejects(
    () =>
      updateLine(
        env,
        request('PUT', `/api/lines/${line.id}`, { token, body: { moves: [{ uci: 'e2e5' }] } }),
        line.id,
      ),
    { status: 400 },
  );
  await assert.rejects(
    () =>
      updateLine(
        env,
        request('PUT', `/api/lines/${line.id}`, {
          token,
          body: { moves: Array.from({ length: 301 }, () => ({ uci: 'e2e4' })) },
        }),
        line.id,
      ),
    { status: 400 },
  );
});

test('deleteLine, deleteChapter, and deleteStudy clean up dependent rows', async () => {
  const { env, token } = await setup();

  async function createReviewableLine(studyId, chapterTitle, lineTitle, rating = 'good') {
    const chapter = await makeChapter(env, token, studyId, chapterTitle);
    const line = await makeLine(env, token, chapter.id, lineTitle);
    await updateLine(
      env,
      request('PUT', `/api/lines/${line.id}`, { token, body: { moves: [{ uci: 'e2e4' }] } }),
      line.id,
    );
    await reviewCard(
      env,
      request('POST', `/api/train/${line.id}/review`, { token, body: { rating } }),
      line.id,
    );
    return { chapter, line };
  }

  const study = await makeStudy(env, token, 'Delete me');
  const first = await createReviewableLine(study.id, 'First', 'Line one');
  const second = await createReviewableLine(study.id, 'Second', 'Line two');

  await deleteLine(env, request('DELETE', `/api/lines/${first.line.id}`, { token }), first.line.id);
  const cardCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM cards WHERE line_id = ?')
    .bind(first.line.id)
    .first();
  const reviewCount = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM reviews r JOIN cards cd ON cd.id = r.card_id WHERE cd.line_id = ?',
  )
    .bind(first.line.id)
    .first();
  assert.equal(cardCount.n, 0);
  assert.equal(reviewCount.n, 0);

  await deleteChapter(
    env,
    request('DELETE', `/api/chapters/${second.chapter.id}`, { token }),
    second.chapter.id,
  );
  const lineCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM lines WHERE chapter_id = ?')
    .bind(second.chapter.id)
    .first();
  assert.equal(lineCount.n, 0);

  await deleteStudy(env, request('DELETE', `/api/studies/${study.id}`, { token }), study.id);
  const remaining = await env.DB.prepare('SELECT COUNT(*) AS n FROM studies WHERE id = ?')
    .bind(study.id)
    .first();
  assert.equal(remaining.n, 0);
});
