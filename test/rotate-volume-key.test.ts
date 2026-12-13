import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/rotate-volume-key.ts', import.meta.url));
const dbModule = JSON.stringify(new URL('../src/db.ts', import.meta.url).href);

// Throwaway keys, generated per run.
const [keyA, keyB, keyC] = [0, 1, 2].map(() => randomBytes(64).toString('hex'));

const node = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, args, { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });

const rotate = (path: string, env: Record<string, string>) => node([cli], { FP_DB_PATH: path, ...env });

/** Opens the database the way the server does, in a fresh process, and runs `body` against it. */
function withDb(path: string, key: string | undefined, body: string) {
  const code = `const { openDb, closeDb, run, one } = await import(${dbModule});
    const db = openDb(${JSON.stringify(path)});
    ${body}
    closeDb(db);`;
  return node(['--input-type=module', '-e', code], key ? { ENC_VOLUME_KEY: key } : {});
}

const insert = `run(db, "INSERT INTO stations (id, callsign, kind, lat, lon, bay_count, created_at) VALUES ('s1','ROTATE-1','fixed',0,0,1,'2026-01-01T00:00:00Z')");`;
const select = `process.stdout.write(one(db, 'SELECT callsign FROM stations').callsign);`;

function sealedDb(key: string | undefined = keyA) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-rotate-vol-'));
  const path = join(dir, 'fp.db');
  const made = withDb(path, key, insert);
  assert.equal(made.status, 0, made.stderr);
  return { dir, path };
}

test('rotation keeps the data, switches the key and keeps the previous file', () => {
  const { dir, path } = sealedDb();
  const before = readFileSync(path);

  const res = rotate(path, { ENC_VOLUME_KEY: keyA, ENC_VOLUME_KEY_NEW: keyB });
  assert.equal(res.status, 0, res.stderr);
  for (const secret of [keyA, keyB]) assert.ok(!(res.stdout + res.stderr).includes(secret));

  const files = readdirSync(dir);
  assert.equal(files.length, 3, 'database, backup and lock file, no temp file');
  assert.ok(files.includes('fp.db.lock'));
  const backup = files.find((f) => f.includes('.pre-rotate-'))!;
  assert.deepEqual(readFileSync(join(dir, backup)), before);
  if (process.platform !== 'win32') {
    for (const f of files) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, f);
  }

  assert.equal(withDb(path, keyB, select).stdout, 'ROTATE-1');
  const sealedB = readFileSync(path);
  assert.notEqual(withDb(path, keyA, select).status, 0, 'the old key no longer opens it');
  assert.deepEqual(readFileSync(path), sealedB);
});

test('a refused rotation leaves the database untouched', () => {
  const { dir, path } = sealedDb();
  const before = readFileSync(path);

  const refused: Record<string, string>[] = [
    { ENC_VOLUME_KEY: keyB, ENC_VOLUME_KEY_NEW: keyC }, // wrong current key
    { ENC_VOLUME_KEY_NEW: keyC },                       // current key missing
    { ENC_VOLUME_KEY: keyA },                           // new key missing
    { ENC_VOLUME_KEY: keyA, ENC_VOLUME_KEY_NEW: keyA }, // unchanged key
    { ENC_VOLUME_KEY: keyA, ENC_VOLUME_KEY_NEW: 'too-short' },
  ];
  for (const env of refused) assert.equal(rotate(path, env).status, 1, Object.keys(env).join());
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(readdirSync(dir).sort(), ['fp.db', 'fp.db.lock']);

  for (const suffix of ['-wal', '.tmp']) {
    const other = sealedDb();
    writeFileSync(`${other.path}${suffix}`, 'leftover');
    const sealed = readFileSync(other.path);
    assert.equal(rotate(other.path, { ENC_VOLUME_KEY: keyA, ENC_VOLUME_KEY_NEW: keyB }).status, 1, suffix);
    assert.deepEqual(readFileSync(other.path), sealed);
    assert.deepEqual(readdirSync(other.dir).sort(), ['fp.db', `fp.db${suffix}`, 'fp.db.lock'].sort());
  }
});

test('a plaintext or missing database is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-rotate-vol-'));
  const path = join(dir, 'fp.db');
  const env = { ENC_VOLUME_KEY: keyA, ENC_VOLUME_KEY_NEW: keyB };
  assert.equal(rotate(path, env).status, 1);
  assert.deepEqual(readdirSync(dir), []);

  writeFileSync(path, 'SQLite format 3\0 plaintext image');
  const res = rotate(path, env);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /not sealed/);
  assert.deepEqual(readdirSync(dir).sort(), ['fp.db', 'fp.db.lock']);
});
