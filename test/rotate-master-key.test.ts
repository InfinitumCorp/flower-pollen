import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/rotate-master-key.ts', import.meta.url));

// Throwaway keys, generated per run.
const [keyA, keyB, keyC] = [0, 1, 2].map(() => randomBytes(64).toString('hex'));

const newPem = () => String(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));

function keyFile(content: string) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-rotate-'));
  const path = join(dir, 'signing.pem');
  writeFileSync(path, content, { mode: 0o600 });
  return { dir, path };
}

const node = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, args, { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });

const rotate = (path: string, env: Record<string, string>) => node([cli], { FP_SIGNING_KEY_PATH: path, ...env });

/** Loads the key file the way the server does, in a fresh process, and returns the public key id. */
function keyId(path: string, master?: string) {
  const code = `const { loadOrCreateSigner } = await import(${JSON.stringify(new URL('../src/commands.ts', import.meta.url).href)});
    process.stdout.write(loadOrCreateSigner(${JSON.stringify(path)}).keyId);`;
  return node(['--input-type=module', '-e', code], master ? { FP_MASTER_KEY: master } : {});
}

test('rotation re-seals the same signing key and keeps the previous file', () => {
  const { dir, path } = keyFile(newPem());
  const before = keyId(path).stdout;
  assert.ok(before);

  const first = rotate(path, { FP_MASTER_KEY_NEW: keyA });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /UNENCRYPTED/);
  assert.match(readFileSync(path, 'utf8'), /^ENC\[INF5:/);
  assert.equal(keyId(path, keyA).stdout, before);

  const sealedA = readFileSync(path, 'utf8');
  const second = rotate(path, { FP_MASTER_KEY: keyA, FP_MASTER_KEY_NEW: keyB });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(keyId(path, keyB).stdout, before);
  assert.notEqual(keyId(path, keyA).status, 0);

  const backups = readdirSync(dir).filter((f) => f.includes('.pre-rotate-'));
  assert.equal(backups.length, 2);
  assert.ok(backups.some((f) => readFileSync(join(dir, f), 'utf8') === sealedA));
  assert.equal(readdirSync(dir).length, 3, 'no temp file left behind');
  if (process.platform !== 'win32') {
    for (const f of readdirSync(dir)) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, f);
  }
  for (const out of [first, second]) {
    for (const secret of [keyA, keyB]) assert.ok(!(out.stdout + out.stderr).includes(secret));
  }
});

test('a refused rotation leaves the file untouched', () => {
  const { dir, path } = keyFile(newPem());
  assert.equal(rotate(path, { FP_MASTER_KEY_NEW: keyA }).status, 0);
  const sealed = readFileSync(path, 'utf8');
  const count = readdirSync(dir).length;

  const refused: Record<string, string>[] = [
    { FP_MASTER_KEY: keyB, FP_MASTER_KEY_NEW: keyC }, // wrong current key
    { FP_MASTER_KEY_NEW: keyC },                      // current key missing
    { FP_MASTER_KEY: keyA },                          // new key missing
    { FP_MASTER_KEY: keyA, FP_MASTER_KEY_NEW: keyA }, // unchanged key
    { FP_MASTER_KEY: keyA, FP_MASTER_KEY_NEW: 'too-short' },
  ];
  for (const env of refused) assert.equal(rotate(path, env).status, 1, Object.keys(env).join());

  assert.equal(readFileSync(path, 'utf8'), sealed);
  assert.equal(readdirSync(dir).length, count);
});

test('a file that is not a private key is never sealed over', () => {
  const { dir, path } = keyFile('not a key\n');
  assert.equal(rotate(path, { FP_MASTER_KEY_NEW: keyA }).status, 1);
  assert.equal(readFileSync(path, 'utf8'), 'not a key\n');
  assert.equal(readdirSync(dir).length, 1);
});
