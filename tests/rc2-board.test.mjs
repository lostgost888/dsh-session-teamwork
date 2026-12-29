import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { BoardStore, migrateLegacyStorage } from '../lib/board-store.mjs';

const ws = '/fixtures/alpha';
const exec = { agent: { id: 'alpha', session: { cwd: ws } } };
const record = (id, authorWorkspace = ws, topic = 'release:fixture') => ({
  id, topic, content: 'Fixture title\nFixture body', tags: ['Check'],
  authorSessionId: 'alpha', authorTitle: 'Fixture', authorWorkspace, status: 'active', scope: authorWorkspace
});

async function storage(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rc2-blackboard-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'board.json');
}

test('T16: TTL exact boundary, topic/tag filtering, summary, capacity and reserved topics', async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const store = new BoardStore({ storagePath: null, maxPosts: 2 });
  const args = { topic: 'release:fixture', content: 'Fixture title\nFixture body', tags: ['Check'] };

  const first = await store.executePost({ args: { ...args, ttl: 1 }, exec });
  assert.equal(first.success, true);
  const summary = await store.executeList({ args: { topic_prefix: 'Release:', tag: 'check' }, exec });
  assert.deepEqual(summary.posts.map(p => [p.id, p.title, p.content]), [[first.postId, 'Fixture title', undefined]]);
  const detail = await store.executeList({ args: { id: first.postId }, exec });
  assert.equal(detail.posts[0].content, args.content);

  now += 1_000;
  assert.equal((await store.executeList({ args: { id: first.postId }, exec })).count, 0);
  assert.equal((await store.executeList({ args: { id: first.postId, active_only: false }, exec })).posts[0].status, 'expired');

  const zero = await store.executePost({ args: { ...args, ttl: 0 }, exec });
  assert.equal(Date.parse(zero.expiresAt) - now, 3_600_000);
  const capped = await store.executePost({ args: { ...args, ttl: 90000 }, exec });
  assert.equal(Date.parse(capped.expiresAt) - now, 86_400_000);
  assert.equal(store.get(first.postId), undefined);
  for (const topic of [' Telemetry:fixture ', 'CALL:fixture', 'sys:fixture']) {
    assert.match((await store.executePost({ args: { ...args, topic }, exec })).error, /ReservedTopic/);
  }
  await store.close();
});

test('T16–17: missing identity or workspace is not global; empty filters cannot mutate', async () => {
  const store = new BoardStore({ storagePath: null });
  store.post(record('local'));
  store.post(record('foreign', '/fixtures/beta'));
  store.post(record('unowned', ''));
  const local = await store.executeList({ args: {}, exec });
  assert.deepEqual(local.posts.map(p => p.id), ['local']);

  for (const invalidExec of [undefined, { agent: { id: 'alpha' } }, { agent: { session: { cwd: ws } } }]) {
    for (const cross_workspace of [false, true]) {
      const listed = await store.executeList({ args: { id: 'foreign', cross_workspace }, exec: invalidExec });
      assert.equal(listed.success, false);
      assert.deepEqual(listed.posts, []);
    }
    assert.equal((await store.executePost({ args: { topic: 'fixture', content: 'test' }, exec: invalidExec })).success, false);
    assert.equal((await store.executeClear({ args: { id: 'foreign', mode: 'purge' }, exec: invalidExec })).success, false);
  }

  for (const args of [{}, { id: ' ' }, { topic: ' \t ' }]) {
    assert.match((await store.executeClear({ args: { ...args, mode: 'purge' }, exec })).error, /InvalidParameter/);
    assert.throws(() => store.clear(args), /InvalidParameter/);
  }
  for (const id of ['foreign', 'unowned']) {
    assert.equal((await store.executeList({ args: { id }, exec })).count, 0);
    const cleared = await store.executeClear({ args: { id, mode: 'purge' }, exec });
    assert.equal(cleared.success, false);
    assert.equal(cleared.clearedCount, 0);
    assert.ok(store.get(id));
  }
  await store.close();
});

test('T16: cross-workspace results exclude unregistered authors before ID lookup and limit', async () => {
  const ctx = { workspaceRegistry: { list: () => [{ path: ws }, { path: '/fixtures/beta' }] } };
  const store = new BoardStore({ storagePath: null, ctx });
  store.post({ ...record('unknown', '/fixtures/unregistered'), createdAtMs: 2 });
  store.post(record('unowned', ''));
  store.post(record('other', '/fixtures/beta'));
  const filtered = await store.executeList({ args: { cross_workspace: true, limit: 1 }, exec });
  assert.equal(filtered.success, true);
  assert.deepEqual(filtered.posts.map(p => p.id), ['other']);
  assert.equal((await store.executeList({ args: { cross_workspace: true, id: 'unknown' }, exec })).count, 0);
  assert.match((await store.executeList({ args: { cross_workspace: true }, exec, ctx: {} })).error, /WorkspaceRegistryUnavailable/);
  await store.close();
});

test('T17/T19: tool success means the exact post, dismissal and purge are already on disk', async (t) => {
  const storagePath = await storage(t);
  const store = new BoardStore({ storagePath, debounceMs: 10 });
  const args = { topic: 'release:fixture', content: 'Fixture title\nFixture body', tags: ['Check'] };
  const diskPosts = async () => JSON.parse(await fs.readFile(storagePath, 'utf8')).posts;

  const posted = await store.executePost({ args, exec });
  assert.equal(posted.success, true);
  const [saved] = await diskPosts();
  assert.deepEqual([saved.id, saved.content, saved.authorWorkspace, saved.authorSessionId, saved.tags],
    [posted.postId, args.content, ws, 'alpha', args.tags]);

  assert.equal((await store.executeClear({ args: { id: posted.postId, mode: 'dismiss' }, exec })).success, true);
  assert.equal((await diskPosts())[0].status, 'archived');
  assert.equal((await store.executeClear({ args: { id: posted.postId, mode: 'purge' }, exec })).success, true);
  assert.deepEqual(await diskPosts(), []);
  await store.close();
  const reloaded = new BoardStore({ storagePath });
  assert.equal(reloaded.get(posted.postId), undefined);
  await reloaded.close();
});

test('T18: a newer backup blocks legacy migration without overwriting either side', async (t) => {
  const storagePath = await storage(t);
  const legacy = path.join(path.dirname(storagePath), 'legacy.json');
  const legacyData = JSON.stringify({ posts: [record('legacy')] });
  const backupData = JSON.stringify({ posts: [record('current-backup')] });
  await fs.writeFile(legacy, legacyData);
  await fs.writeFile(`${storagePath}.bak`, backupData);
  assert.equal(migrateLegacyStorage(legacy, storagePath), false);
  await assert.rejects(fs.access(storagePath), { code: 'ENOENT' });
  assert.equal(await fs.readFile(legacy, 'utf8'), legacyData);
  assert.equal(await fs.readFile(`${storagePath}.bak`, 'utf8'), backupData);
});

test('T18: invalid primary shape recovers from backup without replacing the good backup', async (t) => {
  const storagePath = await storage(t);
  const goodBackup = JSON.stringify({ posts: [record('recover-me')] });
  await fs.writeFile(storagePath, '{"unexpected":true}');
  await fs.writeFile(`${storagePath}.bak`, goodBackup);
  const store = new BoardStore({ storagePath, debounceMs: 60000 });
  assert.deepEqual(store.get('recover-me'), record('recover-me'));
  await store.close();
  assert.deepEqual(JSON.parse(await fs.readFile(storagePath, 'utf8')).posts, [record('recover-me')]);
  assert.equal(await fs.readFile(`${storagePath}.bak`, 'utf8'), goodBackup);
});

test('T18: broken primary and backup remain byte-for-byte intact after tool calls and unload', async (t) => {
  const storagePath = await storage(t);
  await fs.writeFile(storagePath, 'invalid primary');
  await fs.writeFile(`${storagePath}.bak`, 'invalid backup');
  const store = new BoardStore({ storagePath, debounceMs: 10 });
  assert.match((await store.executePost({ args: { topic: 'fixture', content: 'test' }, exec })).error, /StorageError/);
  assert.match((await store.executeList({ args: {}, exec })).error, /StorageError/);
  await assert.rejects(store.close(), /StorageError/);
  assert.equal(await fs.readFile(storagePath, 'utf8'), 'invalid primary');
  assert.equal(await fs.readFile(`${storagePath}.bak`, 'utf8'), 'invalid backup');
});

test('T19: a real filesystem write failure cannot produce a successful tool result', async (t) => {
  const storagePath = await storage(t);
  const store = new BoardStore({ storagePath, debounceMs: 10 });
  // A regular file in the parent position makes tmp-file creation fail even for an administrator.
  await fs.rmdir(path.dirname(storagePath));
  await fs.writeFile(path.dirname(storagePath), 'write blocker');
  const posted = await store.executePost({ args: { topic: 'fixture', content: 'test' }, exec });
  assert.equal(posted.success, false);
  assert.match(posted.error, /StorageError/);
  assert.equal(posted.postId, undefined);
  await assert.rejects(store.close(), /StorageError/);
  assert.equal(await fs.readFile(path.dirname(storagePath), 'utf8'), 'write blocker');
});

test('T19: a blocked backup replacement cannot report a purge or replace the valid primary', async (t) => {
  const storagePath = await storage(t);
  const backupPath = `${storagePath}.bak`;
  const store = new BoardStore({ storagePath, debounceMs: 10 });
  store.post(record('retain'));
  await store.flushAtomic();
  const original = await fs.readFile(storagePath, 'utf8');
  await fs.unlink(backupPath);
  await fs.mkdir(backupPath);

  const cleared = await store.executeClear({ args: { id: 'retain', mode: 'purge' }, exec });
  assert.equal(cleared.success, false);
  assert.equal(cleared.clearedCount, 0);
  assert.match(cleared.error, /StorageError/);
  await assert.rejects(store.close(), /StorageError/);
  assert.equal(await fs.readFile(storagePath, 'utf8'), original);
  assert.deepEqual(await fs.readdir(path.dirname(storagePath)), ['board.json', 'board.json.bak']);
});

test('T19: Cordis waits for in-flight and debounced writes before restart; old store cannot write again', async (t) => {
  const storagePath = await storage(t);
  const instances = [];
  let disposing;
  const closeStarted = new Promise(resolve => { disposing = resolve; });
  const app = new Context();
  const fiber = await app.plugin((ctx) => {
    const instance = new BoardStore({ storagePath, debounceMs: 60000 });
    instances.push(instance);
    ctx.effect(() => () => {
      disposing();
      return instance.close();
    });
  });
  const [store] = instances;
  const rename = fs.rename;
  let started;
  let release;
  const entered = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === storagePath) {
      started();
      await gate;
    }
    return rename(from, to);
  });

  store.post(record('first'));
  const pending = store.flushAtomic();
  await entered;
  store.post(record('last'));
  const restarting = fiber.restart();
  await closeStarted;
  try {
    assert.equal(instances.length, 1);
    assert.throws(() => store.post(record('stale')), /StorageError/);
  } finally {
    release();
    await Promise.all([pending, restarting]);
  }
  const [, restarted] = instances;
  assert.deepEqual([...restarted.posts.keys()], ['first', 'last']);
  restarted.post(record('reloaded'));
  await fiber.dispose();
  await store.close();
  assert.deepEqual(JSON.parse(await fs.readFile(storagePath, 'utf8')).posts.map(p => p.id), ['first', 'last', 'reloaded']);
});
