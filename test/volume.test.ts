// Encrypted-at-rest database (ENC_VOLUME_KEY): first run, migration, checkpoints and fail-closed keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { checkpointDb, closeDb, openDb, persistCommands, run, tx, one, type DB } from '../src/db.ts';

const KEY = randomBytes(64).toString('hex');
process.env.ENC_VOLUME_KEY = KEY; // read lazily on first openDb(); each test file is its own process

const dir = mkdtempSync(join(tmpdir(), 'fp-volume-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const addStation = (db: DB, id: string) =>
  run(db, 'INSERT INTO stations (id,callsign,kind,lat,lon,bay_count,created_at) VALUES (?,?,?,?,?,?,?)',
    id, id, 'fixed', 0, 0, 1, 't');
const stations = (db: DB) => Number(one(db, 'SELECT count(*) AS n FROM stations')!.n);
const isPlainSqlite = (path: string) => readFileSync(path).subarray(0, 15).toString() === 'SQLite format 3';

/** Reads the file as a restarted process would, without touching the live handle. */
function onDisk(path: string): number {
  const db = openDb(path);
  const n = stations(db);
  db.close();
  return n;
}

test('a new database is sealed from the first open and survives close and reopen', () => {
  const path = join(dir, 'new.db');
  let db = openDb(path);
  assert.ok(existsSync(path));
  assert.equal(isPlainSqlite(path), false);
  // POSIX permission bits are not meaningful on Windows.
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o077, 0);
  addStation(db, 'alpha');
  assert.equal(closeDb(db), true);
  assert.equal(readFileSync(path).includes('alpha'), false);
  db = openDb(path);
  assert.equal(stations(db), 1);
  // Grows well past the size it was loaded with.
  tx(db, () => { for (let i = 0; i < 3000; i++) addStation(db, `s-${i}-${'x'.repeat(100)}`); });
  closeDb(db);
  assert.equal(onDisk(path), 3001);
});

test('checkpoints persist committed changes while the database is still open', () => {
  const path = join(dir, 'checkpoint.db');
  const db = openDb(path);
  assert.equal(checkpointDb(db), false, 'nothing changed');
  addStation(db, 'alpha');
  assert.equal(onDisk(path), 0, 'not yet written');
  assert.equal(persistCommands(db), false, 'no new station command');
  tx(db, () => assert.equal(checkpointDb(db), false, 'never inside a transaction'));
  assert.equal(checkpointDb(db), true);
  assert.equal(onDisk(path), 1);
  assert.equal(checkpointDb(db), false);
  run(db, `INSERT INTO station_commands (id,station_id,counter,kind,body,sig,created_at) VALUES ('c','alpha',1,'recall','{}','s','t')`);
  assert.equal(persistCommands(db), true);
  assert.equal(persistCommands(db), false);
  db.close();
});

test('a plaintext WAL database is migrated, including writes still in the -wal file', () => {
  const path = join(dir, 'legacy.db');
  // Build a plaintext database the way the server does without a key, and leave its writer open
  // long enough to copy a main file whose rows are only in the WAL.
  const seed = openDb(join(dir, 'seed.db'));
  const schema = seed.prepare(`SELECT sql FROM sqlite_master WHERE name = 'stations'`).get() as { sql: string };
  seed.close();
  const writer = new DatabaseSync(join(dir, 'writer.db'));
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  writer.exec(schema.sql);
  writer.exec(`INSERT INTO stations (id,callsign,kind,lat,lon,bay_count,created_at) VALUES ('old','old','fixed',0,0,1,'t')`);
  writeFileSync(path, readFileSync(join(dir, 'writer.db')));
  writeFileSync(`${path}-wal`, readFileSync(join(dir, 'writer.db-wal')));
  writer.close();

  const db = openDb(path);
  assert.equal(stations(db), 1);
  assert.equal(isPlainSqlite(path), false, 'sealed on open');
  assert.equal(existsSync(`${path}-wal`), false, 'no plaintext WAL left behind');
  closeDb(db);
  assert.equal(onDisk(path), 1);
});

test('tampered and unrecognised files are refused and left untouched', () => {
  const path = join(dir, 'tamper.db');
  closeDb(openDb(path));
  const sealed = readFileSync(path);
  sealed[sealed.length >> 1] ^= 1;
  writeFileSync(path, sealed);
  assert.throws(() => openDb(path), /cannot open encrypted database/);
  assert.deepEqual(readFileSync(path), sealed);

  const junk = join(dir, 'junk.db');
  writeFileSync(junk, 'definitely not a database');
  assert.throws(() => openDb(junk), /neither a sealed volume nor a SQLite database/);
  assert.equal(readFileSync(junk, 'utf8'), 'definitely not a database');
});

test('a malformed key stops startup instead of writing plaintext', () => {
  const path = join(dir, 'typo.db');
  const script = `const { openDb } = await import('./src/db.ts'); openDb(${JSON.stringify(path)});`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script],
    { encoding: 'utf8', env: { ...process.env, ENC_VOLUME_KEY: KEY.slice(1) } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ENC_VOLUME_KEY is set but is not 64 bytes/);
  assert.equal(r.stderr.includes(KEY.slice(1)), false, 'the key is never echoed');
  assert.equal(existsSync(path), false);
});

test('server state survives a hard kill after a checkpoint', async () => {
  const path = join(dir, 'server.db');
  const env = { ...process.env, FP_DB_PATH: path, FP_SIGNING_KEY_PATH: join(dir, 'signing.pem'),
    FP_CHECKPOINT_MS: '50', PORT: '0', HOST: '127.0.0.1' };
  const start = async () => {
    const child = spawn(process.execPath, ['src/server.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    for (let i = 0; i < 200 && !out.includes('Server listening'); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, /Server listening/);
    return { child, out: () => out };
  };

  const first = await start();
  assert.match(first.out(), /bootstrap/);
  first.child.kill('SIGKILL');
  await once(first.child, 'exit');

  const second = await start();
  assert.equal(second.out().includes('[bootstrap]'), false, 'the commander key was persisted');
  second.child.kill('SIGTERM');
  const [code, signal] = await once(second.child, 'exit');
  // Windows has no SIGTERM handler delivery: the child is terminated outright (code null).
  if (process.platform === 'win32') assert.ok(code === 0 || signal === 'SIGTERM');
  else assert.equal(code, 0);
  assert.equal(isPlainSqlite(path), false);
});
