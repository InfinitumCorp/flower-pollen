/**
 * Re-seals the database file under a new ENC_VOLUME_KEY. Stop the server first;
 * the command refuses to run while a server holds the database lock.
 * Keys come from the environment only, so they never show up in the process list or shell arguments:
 *   ENC_VOLUME_KEY      the current key
 *   ENC_VOLUME_KEY_NEW  the replacement key
 */
import { existsSync } from 'node:fs';
import { lockDb } from './lock.ts';
import { decodeMasterKey, rotateVolumeFile } from './secrets.ts';

const path = process.env.FP_DB_PATH ?? './data/flower-pollen.db';

function fail(msg: string): never {
  console.error(`[rotate-volume-key] ${msg}`);
  process.exit(1);
}

function readKey(name: string): Uint8Array {
  const raw = process.env[name];
  if (!raw) fail(`set ${name}`);
  return decodeMasterKey(raw) ?? fail(`${name} must be 64 bytes, hex or base64`);
}

const newKey = readKey('ENC_VOLUME_KEY_NEW');
const oldKey = readKey('ENC_VOLUME_KEY');

try {
  if (existsSync(path)) lockDb(path); // a missing database is refused below without leaving a lock file
  const { backup } = rotateVolumeFile(path, oldKey, newKey);
  console.log(`[rotate-volume-key] ${path} is now sealed under the new key.`);
  console.log(`[rotate-volume-key] previous file kept at ${backup}`);
  console.log('[rotate-volume-key] set ENC_VOLUME_KEY to the new value, start the server, then remove the backup.');
} catch (err) {
  fail(`${path} was not changed: ${(err as Error).message}`);
}
