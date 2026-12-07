'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const canonicalPath = require('node:util').promisify(require('node:fs').realpath.native);
const { execFile } = require('node:child_process');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// SQLite can create shared-memory files even for a read-only WAL connection.
// Enforce the source's read-only contract outside the SQLite connection itself.
const PROFILE = `(version 1)(allow default)(deny file-write*)(deny network*)
  (deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath (param "ROOT")))
  (allow file-read-data (literal (param "DB")) (literal (param "WAL")) (literal (param "SHM")))`;

async function regularFile(file, optional = false) {
  try {
    const stat = await fs.lstat(file);
    return stat.isFile() && stat.nlink === 1;
  } catch (error) { return optional && error.code === 'ENOENT'; }
}

function validPath(cwd) {
  return typeof cwd === 'string' && cwd.startsWith('/') && cwd.length <= 4096 &&
    !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(cwd);
}

async function queryIndex(canonicalRoot, query, signal) {
  const db = path.join(canonicalRoot, 'state_5.sqlite');
  try {
    if (!await regularFile(db) || await fs.realpath(db) !== db ||
        !await regularFile(db + '-wal', true) || !await regularFile(db + '-shm', true)) return [];
    const args = ['-D', 'ROOT=' + canonicalRoot, '-D', 'DB=' + db, '-D', 'WAL=' + db + '-wal',
      '-D', 'SHM=' + db + '-shm', '-p', PROFILE, '/usr/bin/sqlite3', '-batch', '-bail', '-safe', '-readonly',
      '-init', '/dev/null', '-json', db];
    const output = await new Promise((resolve, reject) => {
      const child = execFile('/usr/bin/sandbox-exec', args, {
        signal, timeout: 2500, maxBuffer: 8 * 1024 * 1024, env: { LC_ALL: 'C' },
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin.on('error', reject);
      child.stdin.end('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;\n' + query);
    });
    return JSON.parse(output || '[]');
  } catch { return []; } // Unavailable or incompatible index: use the rollout metadata.
}

function sqlIds(ids) {
  return Array.from(ids).filter(id => typeof id === 'string' && UUID.test(id)).map(id => "'" + id + "'").join(',');
}

async function readProjectPaths({ layout, canonicalRoot, entries }, signal) {
  const paths = new Map();
  if (layout !== 'full' || signal?.aborted) return paths;
  const ids = sqlIds(entries.map(e => e.sessionId));
  if (!ids) return paths;
  const rows = await queryIndex(canonicalRoot, `SELECT id, cwd FROM main.threads
    WHERE id IN (${ids}) AND typeof(cwd)='text' AND length(CAST(cwd AS BLOB)) BETWEEN 1 AND 4096;`, signal);
  for (const { id, cwd } of rows) if (validPath(cwd)) paths.set(id, cwd);
  return paths;
}

async function applyProjectPaths(catalog, signal, home = os.homedir(), nativeRoot = process.env.CODEX_HOME || path.join(home, '.codex')) {
  const paths = await readProjectPaths(catalog, signal);
  const local = catalog.canonicalRoot === nativeRoot;
  const missing = new Map(), checked = new Map();
  function localPath(cwd) {
    return validPath(cwd) && cwd.startsWith(home + '/') && path.normalize(cwd) === cwd &&
      !cwd.slice(home.length + 1).split('/').some(part => part.startsWith('.'));
  }
  async function directory(cwd) {
    if (!checked.has(cwd)) {
      try { checked.set(cwd, (await fs.stat(cwd)).isDirectory()); }
      catch (error) { checked.set(cwd, ['ENOENT', 'ENOTDIR'].includes(error.code) ? false : undefined); }
    }
    return checked.get(cwd);
  }
  for (const entry of catalog.entries) {
    entry.cwd = paths.get(entry.sessionId) || entry.cwd;
    if (local && localPath(entry.cwd) && await directory(entry.cwd) === false) {
      entry.cwdUnavailable = true;
      if (paths.has(entry.sessionId)) missing.set(entry.sessionId, entry);
    }
  }
  if (!missing.size || signal?.aborted) return;
  // A repo rename can leave multiple historical origin URLs at the same path.
  // Follow their matches only when the surviving checkouts converge. Return
  // paths only; remote URLs can contain credentials and stay inside SQLite.
  const rows = await queryIndex(catalog.canonicalRoot, `WITH old AS (
    SELECT DISTINCT cwd FROM threads WHERE id IN (${sqlIds(missing.keys())})
  ), origins AS (
    SELECT DISTINCT t.cwd, t.git_origin_url AS origin FROM threads t JOIN old ON old.cwd=t.cwd
    WHERE t.git_origin_url IS NOT NULL AND t.git_origin_url != ''
  ) SELECT DISTINCT origins.cwd AS oldPath, t.cwd FROM origins JOIN threads t
    ON t.git_origin_url=origins.origin WHERE t.cwd != origins.cwd LIMIT 4097;`, signal);
  if (rows.length > 4096) return;
  const destinations = new Map();
  for (const { oldPath, cwd } of rows) {
    if (!localPath(cwd) || !await directory(cwd)) continue;
    const git = await fs.lstat(path.join(cwd, '.git')).catch(() => null);
    if (!git?.isDirectory() && !git?.isFile()) continue;
    const resolved = await canonicalPath(cwd).catch(() => null);
    if (!resolved || !localPath(resolved)) continue;
    const matches = destinations.get(oldPath) || new Set();
    matches.add(resolved);
    destinations.set(oldPath, matches);
  }
  for (const entry of missing.values()) {
    const matches = destinations.get(entry.cwd);
    if (matches?.size !== 1) continue;
    [entry.cwd] = matches;
    delete entry.cwdUnavailable;
  }
}

module.exports = { readProjectPaths, applyProjectPaths };
