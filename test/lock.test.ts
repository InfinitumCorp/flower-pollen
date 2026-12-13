// One owner per database file: a second server or a key rotation must be refused while it is in use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockDb } from '../src/lock.ts';

const server = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const rotateCli = fileURLToPath(new URL('../src/rotate-volume-key.ts', import.meta.url));

const dir = mkdtempSync(join(tmpdir(), 'fp-lock-'));
const children: ChildProcess[] = [];
test.after(() => {
  for (const c of children) c.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

test('a held lock refuses a second owner until it is released', () => {
  const path = join(dir, 'unit.db');
  const release = lockDb(path);
  assert.throws(() => lockDb(path), /in use by another process/);
  assert.throws(() => lockDb(path), /in use by another process/, 'a refused attempt must not drop the lock');
  if (process.platform !== 'win32') assert.equal(statSync(`${path}.lock`).mode & 0o077, 0);
  release();
  release(); // harmless twice
  lockDb(path)();
});

test('an in-memory database takes no lock', () => {
  lockDb(':memory:');
  lockDb(':memory:');
  assert.equal(existsSync(':memory:.lock'), false);
});

test('a running server blocks a second server and key rotation; a killed one leaves no stale lock', async () => {
  const path = join(dir, 'server.db');
  const [key, newKey] = [0, 1].map(() => randomBytes(64).toString('hex'));
  const env = { PATH: process.env.PATH ?? '', FP_DB_PATH: path, ENC_VOLUME_KEY: key,
    FP_SIGNING_KEY_PATH: join(dir, 'signing.pem'), PORT: '0', HOST: '127.0.0.1' };
  const start = async () => {
    const child = spawn(process.execPath, [server], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    for (let i = 0; i < 200 && !out.includes('Server listening'); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, /Server listening/);
    return child;
  };
  const rotate = () => spawnSync(process.execPath, [rotateCli],
    { env: { ...env, ENC_VOLUME_KEY_NEW: newKey }, encoding: 'utf8' });

  const first = await start();
  const sealed = readFileSync(path);

  const second = spawnSync(process.execPath, [server], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(second.status, 1, second.stderr);
  assert.match(second.stderr, /in use by another process/);

  const refused = rotate();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /in use by another process/);
  assert.deepEqual(readFileSync(path), sealed);
  assert.equal(readdirSync(dir).some((f) => f.includes('.pre-rotate-')), false);

  first.kill('SIGKILL');
  await once(first, 'exit');
  const after = rotate();
  assert.equal(after.status, 0, after.stderr);
});
