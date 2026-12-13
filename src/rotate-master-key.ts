/**
 * Re-seals the command-signing key file under a new FP_MASTER_KEY.
 * Keys come from the environment only, so they never show up in the process list or shell arguments:
 *   FP_MASTER_KEY      the current key (not needed if the file is still plaintext PEM)
 *   FP_MASTER_KEY_NEW  the replacement key
 */
import { decodeMasterKey, rotateSigningKeyFile } from './secrets.ts';

const path = process.env.FP_SIGNING_KEY_PATH ?? './data/command-signing-key.pem';

function fail(msg: string): never {
  console.error(`[rotate-master-key] ${msg}`);
  process.exit(1);
}

function readKey(name: string): Uint8Array | null {
  const raw = process.env[name];
  if (!raw) return null;
  return decodeMasterKey(raw) ?? fail(`${name} must be 64 bytes, hex or base64`);
}

const newKey = readKey('FP_MASTER_KEY_NEW') ?? fail('set FP_MASTER_KEY_NEW to the replacement key');
const oldKey = readKey('FP_MASTER_KEY');

try {
  const { backup, wasSealed } = rotateSigningKeyFile(path, oldKey, newKey);
  console.log(`[rotate-master-key] ${path} is now sealed under the new key.`);
  console.log(`[rotate-master-key] previous file kept at ${backup}${wasSealed ? '' : ' (UNENCRYPTED)'}`);
  console.log('[rotate-master-key] set FP_MASTER_KEY to the new value, restart the server, then remove the backup.');
} catch (err) {
  fail(`${path} was not changed: ${(err as Error).message}`);
}
