// Wraps scripts/dev-pki.sh so tests work on every platform the CI runner uses.
// On Windows plain `bash` is often WSL, which mirrors /tmp and chokes on C:\... paths; Git for
// Windows ships a real MSYS bash with openssl.
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = join(import.meta.dirname, '..', 'scripts', 'dev-pki.sh');

/** Dev PKI directory for one test run. On Windows it doubles as the directory to hand to the script. */
export const pkiDir = mkdtempSync(join(tmpdir(), 'fp-pki-'));

/** Build a throwaway CA and one station certificate. Returns a skip reason, or false if it worked. */
export function makeDevPki(callsign = 'FLOWER-T1'): string | false {
  const opts: Parameters<typeof spawnSync>[2] = { encoding: 'utf8' };
  let cmd: string;
  let args: string[];
  let env: NodeJS.ProcessEnv | undefined;
  if (process.platform === 'win32') {
    // Point the child at the MSYS toolchain explicitly; nothing in it is a .exe/batch that needs the Windows PATH.
    const root = String(process.env.ProgramFiles ?? 'C:\\Program Files') + '\\Git';
    cmd = `${root}\\usr\\bin\\bash.exe`;
    args = ['-c', 'export PATH=/mingw64/bin:/usr/bin:/bin; exec bash "$@"', 'pki', script, pkiDir, callsign];
    env = process.env;
  } else {
    cmd = 'bash';
    args = [script, pkiDir, callsign];
  }
  const gen = spawnSync(cmd, args, { ...opts, env });
  if (gen.error) return `dev PKI unavailable: ${gen.error.message}`;
  if (gen.status !== 0) return `dev PKI unavailable (needs bash + openssl): ${gen.stderr?.slice(0, 200)}`;
  return false;
}
