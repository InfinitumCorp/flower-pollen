/**
 * inf512-v1 encryption of secret material at rest ("512-bit key material": AES-256-GCM /
 * AES-256-XTS+HMAC over HKDF-SHA-512 subkeys; reference implementation in third_party/inf512-v1,
 * frozen envelope, see SECURITY-ENCRYPTION.md).
 *
 * What flower-pollen protects, and how:
 *
 *   1. FP_MASTER_KEY (64 random bytes, hex or base64) вЂ” the deployment master key. It seals the
 *      Ed25519 command-signing key file at rest (GCM envelope in `ENC[INF5:...]` PEM form). API keys
 *      themselves are stored only as SHA-256 hashes today, so there is no key material to seal there;
 *      if recoverable credentials are ever added, store them through `sealSecret`.
 *   2. ENC_VOLUME_KEY (independent 64-byte key) вЂ” AES-256-XTS+HMAC sealing of the local SQLite
 *      database file (records, telemetry, ledger, alerts): the whole file is one envelope, keyed per
 *      file id, decrypted just before opening and resealed just after clean close. While the process
 *      runs, SQLite needs plaintext access (the server exposes no DB port; disk-at-rest is the threat).
 *
 * Behaviour rules (binding):
 *   - No key configured -> previous behaviour, plaintext, one logged warning.
 *   - Legacy plaintext data migrates on write (signing key: resealed when rotated/saved; DB: resealed
 *     on the first clean shutdown); reads accept both forms.
 */
import { createPrivateKey } from 'node:crypto';
import {
  closeSync, copyFileSync, chmodSync, constants, fsyncSync, openSync,
  readFileSync, realpathSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import {
  Inf5Error,
  MASTER_LEN,
  parseHeader,
  randomMaster,
  sealGcm,
  sealXts,
  openGcm,
  openXts,
  tweakFromSector,
} from '../third_party/inf512-v1/index.ts';

export { Inf5Error, randomMaster };

const PRODUCT = 'flower-pollen';

const warned = { master: false, volume: false };
const warnOnce = (which: 'master' | 'volume', msg: string) => {
  if (warned[which]) return;
  warned[which] = true;
  console.warn(`[warn] ${msg}`);
};

/** Decodes hex or base64 into exactly 64 bytes, or null if absent/invalid. Base64 is tried first. */
export function decodeMasterKey(raw: string | undefined | null): Uint8Array | null {
  if (!raw) return null;
  const t = raw.trim();
  if (/^[0-9a-fA-F]{128}$/.test(t)) return new Uint8Array(Buffer.from(t, 'hex'));
  const b64 = Buffer.from(t, 'base64');
  // Distinguish genuine base64 from an accidental non-b64 string: reject lossy decodes.
  if (b64.length === MASTER_LEN && Buffer.from(b64.toString('base64')).equals(Buffer.from(t))) {
    return new Uint8Array(b64);
  }
  return null;
}

// ---------- String secrets (API-key-grade values; also wraps the signing PEM) ----------

let masterKey: Uint8Array | null | undefined;

function master(): Uint8Array | null {
  if (masterKey === undefined) masterKey = decodeMasterKey(process.env.FP_MASTER_KEY);
  return masterKey;
}

/** True when inf512-v1 string sealing is active (FP_MASTER_KEY configured and valid). */
export const secretsEnabled = () => master() !== null;

/** info = "inf512-v1|<product>|<purpose>|<id>"; binds the record id into the subkey derivation. */
function infoOf(purpose: string, id: string): string {
  for (const part of [purpose, id]) {
    if (part.includes('|')) throw new Error(`info components must not contain '|': ${part}`);
  }
  return `inf512-v1|${PRODUCT}|${purpose}|${id}`;
}

/**
 * Seals `plaintext` under the current master key: returns base64(INF5 envelope) with the record id
 * bound into the info string. Throws when no usable master key is configured; callers that want the
 * fallback should check `secretsEnabled()` first.
 */
export function sealSecret(purpose: string, id: string, plaintext: string): string {
  const k = master();
  if (!k) throw new Inf5Error('FP_MASTER_KEY not configured');
  const env = sealGcm(k, infoOf(purpose, id), Buffer.from(plaintext, 'utf8'));
  return Buffer.from(env).toString('base64');
}

/**
 * Opens a value produced by `sealSecret`. A legacy value (valid UTF-8 that is not an INF5 envelope)
 * passes through unchanged so pre-inf512 rows keep working; they migrate on their next write.
 *
 * Fail-closed: anything whose base64 decodes to a valid INF5 header is an envelope, so a tampered
 * envelope, one moved to another record id, or one opened under the wrong master key throws
 * instead of coming back as its own ciphertext. With `strict` (sealed files), nothing falls back.
 */
export function unsealSecret(purpose: string, id: string, stored: string, opts: { strict?: boolean } = {}): string {
  const k = master();
  if (!k) throw new Inf5Error('FP_MASTER_KEY not configured');
  const trim = stored.trim();
  const env = Buffer.from(trim, 'base64');
  try {
    return Buffer.from(openGcm(k, infoOf(purpose, id), env)).toString('utf8');
  } catch (err) {
    if (err instanceof Inf5Error && !opts.strict && !hasInf5Header(env) && looksLikeText(stored)) {
      return stored; // legacy plaintext
    }
    throw err;
  }
}

function hasInf5Header(d: Uint8Array): boolean {
  if (d.length < 8) return false;
  try { parseHeader(d); return true; } catch { return false; }
}

const looksLikeText = (s: string) => !/[^\x20-\x7e\r\n\t+/=]/.test(s.slice(0, 256)) && !s.startsWith('INF5');

// ---------- File at rest: signing-key PEM ----------

const SIG_PURPOSE = 'command-signing-key';
const SEALED_FILE = /^ENC\[INF5:([A-Za-z0-9+/=\r\n]+)\]\s*$/s;

/**
 * Reads a command-signing key file. Sealed files (`ENC[INF5:<base64>]`) are opened with the master
 * key; legacy plaintext PEM passes through as-is (migration happens on next save).
 */
export function readSigningKeyPem(path: string): string {
  const raw = readFileSync(path, 'utf8');
  const m = SEALED_FILE.exec(raw);
  if (!m) return raw;
  if (!master()) warnOnce('master', 'signing key file is inf512-v1-sealed but FP_MASTER_KEY is not set');
  else return unsealSecret(SIG_PURPOSE, path, m[1], { strict: true });
  throw new Inf5Error(`cannot open sealed signing key ${path} without FP_MASTER_KEY`);
}

/** Writes the signing key file: sealed when a master key is configured, plain PEM otherwise. */
export function writeSigningKeyPem(path: string, pem: string, save: (path: string, data: string) => void): void {
  const k = master();
  if (k) save(path, `ENC[INF5:${sealSecret(SIG_PURPOSE, path, pem)}]\n`);
  else {
    warnOnce('master', 'FP_MASTER_KEY not set; command-signing key written unencrypted');
    save(path, pem);
  }
}

/**
 * Re-seals the signing key file under `newKey`. The Ed25519 key itself does not change, so stations
 * keep their pinned public key. `path` must be the same string the server uses (FP_SIGNING_KEY_PATH),
 * because it is bound into the envelope. A plaintext PEM file is sealed for the first time.
 *
 * Nothing is written unless the current file opens, holds a private key, and the new envelope
 * round-trips. The previous file is kept at `backup`; the replacement is atomic.
 */
export function rotateSigningKeyFile(path: string, oldKey: Uint8Array | null, newKey: Uint8Array):
  { backup: string; wasSealed: boolean } {
  if (oldKey && Buffer.from(oldKey).equals(Buffer.from(newKey))) {
    throw new Inf5Error('the new master key is the same as the current one');
  }
  const target = realpathSync(path); // replace the file a symlink points to, not the link
  const raw = readFileSync(target, 'utf8');
  const m = SEALED_FILE.exec(raw);
  const info = infoOf(SIG_PURPOSE, path);
  let pem = raw;
  if (m) {
    if (!oldKey) throw new Inf5Error('the signing key file is sealed: the current master key is required');
    pem = Buffer.from(openGcm(oldKey, info, Buffer.from(m[1], 'base64'))).toString('utf8');
  }
  createPrivateKey(pem); // throws if this is not a private key

  const env = sealGcm(newKey, info, Buffer.from(pem, 'utf8'));
  if (Buffer.from(openGcm(newKey, info, env)).toString('utf8') !== pem) {
    throw new Inf5Error('the new envelope did not round-trip');
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${target}.pre-rotate-${stamp}`;
  copyFileSync(target, backup, constants.COPYFILE_EXCL);
  chmodSync(backup, 0o600);

  const tmp = `${target}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, `ENC[INF5:${Buffer.from(env).toString('base64')}]\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, target);
  return { backup, wasSealed: m !== null };
}

// ---------- Volume: whole-file encryption of the local database (XTS+HMAC) ----------

let volumeKey: Uint8Array | null | undefined;

/** The configured ENC_VOLUME_KEY (64 bytes) or null when absent/invalid. */
export function encVolumeKey(): Uint8Array | null {
  if (volumeKey === undefined) volumeKey = decodeMasterKey(process.env.ENC_VOLUME_KEY);
  return volumeKey;
}

const VOL_INFO = (name: string) => infoOf('volume', name);

/**
 * AES-256-XTS + HMAC-SHA-512 over a whole file, under ENC_VOLUME_KEY. The file name is bound into
 * the info string and the file size into the sector number, so envelopes cannot be transplanted
 * between databases. Plaintext >= 16 bytes required (XTS constraint); smaller files pass through.
 */
export function sealVolumeFile(path: string, data: Buffer): Buffer {
  const k = encVolumeKey();
  if (!k) {
    warnOnce('volume', 'ENC_VOLUME_KEY not set; the local database stays unencrypted at rest');
    return data;
  }
  if (statSync(path).size < 16) return data; // SQLite header makes real DBs ~thousands of bytes
  return Buffer.from(sealXts(k, VOL_INFO(path), new Uint8Array(data), sizeTweak(data.length)));
}

/** Sector = plaintext length XOR a 'FLOW' tag, so envelopes cannot be swapped between files. */
function sizeTweak(plainLen: number): Uint8Array {
  return tweakFromSector(BigInt(plainLen) ^ 0x464c4f57n);
}

/** Opens a volume-sealed file; passthrough for legacy plaintext volumes (no valid INF5 header). */
export function openVolumeFile(path: string, data: Buffer): Buffer {
  const k = encVolumeKey();
  if (!k || !isInf5Xts(data)) return data;
  return Buffer.from(openXts(k, VOL_INFO(path), new Uint8Array(data)));
}

function isInf5Xts(d: Buffer): boolean {
  if (d.length < 8 || d[5] !== 2 /* ALG_XTS */) return false;
  try { parseHeader(new Uint8Array(d)); return true; } catch { return false; }
}

/**
 * sealXts derives its tweak from the plaintext byte length; XTS preserves length, so the envelope
 * length minus the frozen per-envelope overhead (header 8 | salt 32 | tweak 16 | mac 64) recovers
 * exactly the value the sealing side used.
 */
const XTS_ENVELOPE_OVERHEAD = 8 + 32 + 16 + 64;
function sizeTweakForOpen(envelope: Buffer): Uint8Array {
  const plainLen = Math.max(0, envelope.length - XTS_ENVELOPE_OVERHEAD);
  return tweakFromSector(BigInt(plainLen) ^ 0x464c4f57n);
}

