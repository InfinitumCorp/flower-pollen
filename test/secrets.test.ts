import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The master key is cached on first use, so set a throwaway test key before importing the module.
const keyA = randomBytes(64);
process.env.FP_MASTER_KEY = keyA.toString('hex');
const secrets = await import('../src/secrets.ts');
const { sealSecret, unsealSecret, decodeMasterKey, readSigningKeyPem, writeSigningKeyPem, Inf5Error } = secrets;

test('decodeMasterKey accepts 64-byte hex or base64 and rejects anything else', () => {
  assert.deepEqual(decodeMasterKey(keyA.toString('hex')), new Uint8Array(keyA));
  assert.deepEqual(decodeMasterKey(keyA.toString('base64')), new Uint8Array(keyA));
  assert.equal(decodeMasterKey(randomBytes(32).toString('hex')), null);
  assert.equal(decodeMasterKey('not a key'), null);
  assert.equal(decodeMasterKey(undefined), null);
});

test('sealSecret round-trips and binds the record id', () => {
  const sealed = sealSecret('api', 'rec-1', 'hunter2');
  assert.notEqual(sealed, 'hunter2');
  assert.equal(unsealSecret('api', 'rec-1', sealed), 'hunter2');
  // Moved to another record: must throw, not return the ciphertext as "legacy plaintext".
  assert.throws(() => unsealSecret('api', 'rec-2', sealed), Inf5Error);
  assert.throws(() => unsealSecret('other', 'rec-1', sealed), Inf5Error);
});

test('a tampered envelope fails closed', () => {
  const sealed = Buffer.from(sealSecret('api', 'rec-1', 'hunter2'), 'base64');
  sealed[sealed.length - 1] ^= 0x01;
  assert.throws(() => unsealSecret('api', 'rec-1', sealed.toString('base64')), Inf5Error);
});

test('legacy plaintext values still pass through', () => {
  assert.equal(unsealSecret('api', 'rec-1', 'plain-legacy-value'), 'plain-legacy-value');
});

test('sealed signing-key files open, and never fall back when moved or tampered', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-secrets-'));
  const a = join(dir, 'a.pem');
  const b = join(dir, 'b.pem');
  const pem = '-----BEGIN PRIVATE KEY-----\nTESTONLY\n-----END PRIVATE KEY-----\n';
  writeSigningKeyPem(a, pem, (p, d) => writeFileSync(p, d, { mode: 0o600 }));
  const onDisk = readFileSync(a, 'utf8');
  assert.match(onDisk, /^ENC\[INF5:/);
  assert.equal(readSigningKeyPem(a), pem);
  // Transplanted to another path: the path is bound into the envelope.
  writeFileSync(b, onDisk);
  assert.throws(() => readSigningKeyPem(b), Inf5Error);
  // Even a "sealed" wrapper around printable non-envelope text must not pass through.
  writeFileSync(b, 'ENC[INF5:aGVsbG8gd29ybGQ=]\n');
  assert.throws(() => readSigningKeyPem(b), Inf5Error);
});
