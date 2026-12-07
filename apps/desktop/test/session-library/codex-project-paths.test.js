'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { readProjectPaths } = require('../../lib/codex-page-project-paths');
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'threadleaf-cwd-')));
  return { canonicalRoot: root, layout: 'full', entries: [{ sessionId: id }] };
}

test('paths follow the selected IDs and committed WAL updates without writing to the source', async t => {
  const catalog = await fixture(), root = catalog.canonicalRoot;
  const db = new DatabaseSync(path.join(root, 'state_5.sqlite'));
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT)');
  const insert = db.prepare('INSERT INTO threads VALUES (?,?)');
  insert.run(id, '/old/目录'); insert.run(other, '/other/repo');
  assert.deepEqual([...await readProjectPaths(catalog)], [[id, '/old/目录']]);
  db.prepare('UPDATE threads SET cwd=? WHERE id=?').run('/new/中文 项目', id);
  const snapshot = async () => Promise.all((await fs.readdir(root)).sort().map(async name => {
    const s = await fs.stat(path.join(root, name), { bigint: true });
    return [name, s.size, s.mtimeNs, s.ctimeNs];
  }));
  const before = await snapshot();
  assert.deepEqual([...await readProjectPaths(catalog)], [[id, '/new/中文 项目']]);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual([...await readProjectPaths({ ...catalog, layout: 'active-only' })], []);
  db.prepare('UPDATE threads SET cwd=? WHERE id=?').run('relative/path', id);
  assert.deepEqual([...await readProjectPaths(catalog)], []);
});

test('a missing, linked or incompatible state index is optional', async t => {
  const catalog = await fixture(), root = catalog.canonicalRoot;
  assert.deepEqual([...await readProjectPaths(catalog)], []);
  const target = path.join(root, 'other.sqlite');
  const db = new DatabaseSync(target);
  t.after(() => db.close());
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT)');
  db.prepare('INSERT INTO threads VALUES (?,?)').run(id, '/wrong');
  await fs.symlink(target, path.join(root, 'state_5.sqlite'));
  assert.deepEqual([...await readProjectPaths(catalog)], []);
  const broken = await fixture();
  await fs.writeFile(path.join(broken.canonicalRoot, 'state_5.sqlite'), 'invalid database');
  assert.deepEqual([...await readProjectPaths(broken)], []);
});

test('moved projects use a single registered checkout; two checkouts or unrelated repos stay unresolved', async t => {
  const { applyProjectPaths } = require('../../lib/codex-page-project-paths');
  const catalog = await fixture(), home = catalog.canonicalRoot;
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT, git_origin_url TEXT)');
  const insert = db.prepare('INSERT INTO threads VALUES (?,?,?)');
  const old = path.join(home, 'old'), moved = path.join(home, 'renamed');
  await fs.mkdir(path.join(moved, '.git'), { recursive: true });
  insert.run(id, old, null);
  insert.run('before-rebrand', old, 'retired-origin');
  insert.run('historical', old, 'synthetic-origin');
  insert.run(other, moved, 'synthetic-origin');
  const update = async () => {
    catalog.entries = [{ sessionId: id, cwd: '/initial' }];
    await applyProjectPaths(catalog, undefined, home, home);
    return catalog.entries[0];
  };
  assert.equal((await update()).cwd, moved);
  const clone = path.join(home, 'clone');
  await fs.mkdir(path.join(clone, '.git'), { recursive: true });
  insert.run('clone', clone, 'synthetic-origin');
  assert.deepEqual(await update(), { sessionId: id, cwd: old, cwdUnavailable: true });
  db.prepare('UPDATE threads SET git_origin_url=? WHERE id=?').run('other-origin', 'clone');
  insert.run('conflicting-history', old, 'other-origin');
  assert.equal((await update()).cwdUnavailable, true);
  await fs.mkdir(old);
  assert.deepEqual(await update(), { sessionId: id, cwd: old });
});
