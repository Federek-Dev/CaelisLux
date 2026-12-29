import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { NEWS_LIMITS, newcomer, readNews, readSeen } from '../app/lib/news.mjs';
import { LIST_NAME, MOST_LIST, UpdateError, readList } from '../app/lib/updates.mjs';
import { WHATS_NEW } from '../app/public/whats-new.mjs';
import { cleanVersion, isNewer } from '../shared/version.mjs';
import { applyChoice, findList, makeMessage, publish, replaceNews } from '../tools/news.mjs';
import { SigningError, lastNews } from '../tools/signing.mjs';
import { fakeReleases } from './helpers/releases.mjs';
import { temporaryFolder } from './helpers/world.mjs';

const one = (id, more = {}) => ({ id, kind: 'news', title: 'Hi', text: 'Hello', until: 5000, ...more });

test('messages: only complete ones that still count, the newest first', () => {
  assert.deepEqual(readNews([one(1), one(3, { kind: 'warning', more: 'x' }), one(2, { until: 999 }), one(4, { kind: 'later' })], 1000), [one(4), one(3, { kind: 'warning' }), one(1)]);
  assert.equal(readNews([1, 2, 3, 4, 5].map((id) => one(id)), 0).length, NEWS_LIMITS.count);
  for (const bad of [null, 'x', {}, one(0), one('1'), one(1.5), one(1, { until: null }), one(1, { title: '' }), one(1, { title: 'x'.repeat(NEWS_LIMITS.title + 1) }), one(1, { text: ' ' }), one(1, { text: 'x'.repeat(NEWS_LIMITS.text + 1) }), one(1, { text: 5 })]) assert.deepEqual(readNews([bad], 0), []);
  for (const bad of [undefined, null, {}, 'news', 5]) assert.deepEqual(readNews(bad), []);
  // A broken one is never in the way of an update.
  const { signed, makeList, keys } = fakeReleases();
  assert.equal(readList(signed({ ...makeList(), news: [{ id: 'x' }, 7] }), keys).app.version, '1.2.4');
});

test('what someone has seen: new here, from before 1.0.1, and damaged', () => {
  assert.deepEqual(readSeen(newcomer('1.2.3')), { version: '1.2.3', message: null });
  for (const before of [undefined, null, 'x', {}, { version: 1, message: 'x' }, { message: -1 }]) assert.deepEqual(readSeen(before), { version: null, message: 0 });
  assert.deepEqual(readSeen({ version: '1.0.1', message: 7 }), { version: '1.0.1', message: 7 });
});

test('there are notes for this version, and they are in order', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(WHATS_NEW[0].version, version);
  WHATS_NEW.forEach((notes, index) => {
    assert.ok(cleanVersion(notes.version) && notes.text.trim() && (!index || isNewer(WHATS_NEW[index - 1].version, notes.version)));
  });
});

const draft = (more = {}) => ({ kind: 'news', title: ' Hello ', text: 'Hi **all**\n', days: 7, ...more });
const refuses = (work, words) => assert.throws(work, (error) => error instanceof SigningError && words.test(error.message));

test('a message goes into the list from GitHub, and nothing else in it changes', () => {
  const { signed, makeList, keys, pair, key } = fakeReleases();
  const list = { ...makeList({ later: 1 }), extra: { more: true } };
  const now = Date.now();
  const message = makeMessage(draft(), now);
  assert.deepEqual(message, { id: now, kind: 'news', title: 'Hello', text: 'Hi **all**', until: now + 7 * 24 * 60 * 60 * 1000 });
  const bytes = replaceNews(signed(list), [message], pair.privateKey, keys);
  assert.deepEqual(JSON.parse(JSON.parse(bytes).list), { ...list, news: [message] });
  assert.deepEqual(readList(bytes, keys).news, [message]);
  assert.deepEqual(applyChoice([message], { remove: message.id }), []);
  assert.deepEqual(applyChoice([message], { send: draft({ title: 'Two' }) }, now + 1).map(({ title }) => title), ['Two', 'Hello']);
  // CaelisLux 1.0.0 doesn't read a long list, so older messages give way.
  const long = [3, 2, 1].map((id) => makeMessage(draft({ text: '“'.repeat(3500) }), now + id));
  const fitting = replaceNews(signed(list), long, pair.privateKey, keys);
  assert.ok(fitting.length <= MOST_LIST);
  assert.deepEqual(readList(fitting, keys).news.map(({ id }) => id), [now + 3]);
  refuses(() => replaceNews(signed(list), [makeMessage(draft({ text: '\u0001'.repeat(NEWS_LIMITS.text) }))], pair.privateKey, keys), /too long/);
  // Only a list with the right signature is signed again, and only with the right key.
  const other = fakeReleases();
  assert.throws(() => replaceNews(other.signed(list), [message], pair.privateKey, keys), UpdateError);
  assert.throws(() => replaceNews(signed(list), [message], other.pair.privateKey, [key]), UpdateError);
  for (const [bad, words] of [[{ title: ' ' }, /title is missing/], [{ text: '' }, /is empty/], [{ kind: 'x' }, /complete/], [{ days: 5 }, /complete/], [{ title: 'x'.repeat(81) }, /at most 80/], [{ text: 'x'.repeat(4001) }, /text 4000/]]) refuses(() => makeMessage(draft(bad)), words);
  refuses(() => makeMessage(undefined), /title/);
});

test('sending: GitHub gets the list, and an upload that broke off is found again', async (t) => {
  const github = fakeReleases();
  const { keys, fetchFn, pair, list } = github;
  const releases = temporaryFolder(t);
  mkdirSync(path.join(releases, '1.2.4'));
  assert.deepEqual(lastNews(releases, keys), []);
  const { bytes, missing } = await findList({ releases, keys, fetchFn });
  assert.equal(missing, false);
  const signed = replaceNews(bytes, [makeMessage(draft())], pair.privateKey, keys);
  const puts = [];
  const put = (file, version) => { puts.push(version); github.files.set(list, readFileSync(file)); };
  assert.equal(await publish(signed, { releases, keys, fetchFn, put, pause: 1 }), true);
  assert.deepEqual(puts, ['1.2.4']);
  assert.deepEqual([path.join('news', LIST_NAME), path.join('1.2.4', LIST_NAME)].map((name) => readFileSync(path.join(releases, name)).equals(signed)), [true, true]);
  assert.equal(lastNews(releases, keys)[0].title, 'Hello', 'the next version keeps it');
  // GitHub takes the old file away before it takes the new one.
  const second = replaceNews(signed, [makeMessage(draft({ title: 'Two' }))], pair.privateKey, keys);
  await assert.rejects(publish(second, { releases, keys, fetchFn, pause: 1, put() { github.files.delete(list); throw new SigningError('GitHub didn’t take it'); } }), /didn’t take it/);
  const again = await findList({ releases, keys, fetchFn });
  assert.equal(again.missing, true);
  assert.ok(again.bytes.equals(second));
  assert.equal(await publish(signed, { releases, keys, fetchFn, put() {}, tries: 2, pause: 1 }), false, 'GitHub still shows another one');
  await assert.rejects(findList({ releases: temporaryFolder(t), keys, fetchFn }), /no list of versions/);
  await assert.rejects(findList({ releases, keys, fetchFn: async () => { throw new TypeError('no network'); } }), /can’t be reached/);
});
