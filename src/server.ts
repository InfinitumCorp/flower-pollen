import { checkpointDb, closeDb, openDb, tx } from './db.ts';
import { lockDb } from './lock.ts';
import { buildApp } from './app.ts';
import { createApiKey, hasAnyKey } from './auth.ts';
import { sweep } from './domain/missions.ts';
import { pruneTelemetry } from './domain/fleet.ts';
import { loadOrCreateSigner } from './commands.ts';
import { startPx4Bridge, type Px4Bridge } from './px4/bridge.ts';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ConfigError, authThrottleFromConfig, loadNumericConfig, type NumericConfig } from './config.ts';
import { OntologyRegistry } from './ontology.ts';
import { projectProductData, seedOntology } from './ontology-seed.ts';

// Validate numeric settings before touching the database: a bad value exits with a clear message.
let cfg: NumericConfig;
try {
  cfg = loadNumericConfig();
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(`[config] ${err.message}`);
  process.exit(1);
}

const PORT = cfg.PORT;
const HOST = process.env.HOST ?? '127.0.0.1';
const DB_PATH = process.env.FP_DB_PATH ?? './data/flower-pollen.db';
const SWEEP_MS = cfg.FP_SWEEP_MS;
const CHECKPOINT_MS = cfg.FP_CHECKPOINT_MS;

if (DB_PATH !== ':memory:') {
  const { mkdirSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  mkdirSync(dirname(DB_PATH), { recursive: true });
}
// Held until the process exits. A second server, or a key rotation, must not share the database.
try {
  lockDb(DB_PATH);
} catch (err) {
  console.error(`[server] ${(err as Error).message}`);
  process.exit(1);
}
const db = openDb(DB_PATH);

// Ontology semantic layer. File-backed next to the database, unless the database is ephemeral or
// sealed at rest (ENC_VOLUME_KEY): then it stays in memory and is rebuilt from seed + projection,
// so ontology copies of product data never land unsealed on disk.
const ONTOLOGY_PATH = process.env.FP_ONTOLOGY_PATH
  ?? (DB_PATH === ':memory:' || process.env.ENC_VOLUME_KEY ? ':memory:' : `${DB_PATH}.ontology`);
const ontology = new OntologyRegistry(ONTOLOGY_PATH);
seedOntology(ontology);
try {
  projectProductData(db, ontology);
} catch (err) {
  console.warn(`[ontology] initial projection failed: ${(err as Error).message}`);
}

// First run: mint a commander key so the system can be configured. Printed once, stored hashed.
if (!hasAnyKey(db)) {
  const { key } = tx(db, () => createApiKey(db, 'system', 'bootstrap-commander', 'commander'));
  checkpointDb(db);
  console.log(`\n[bootstrap] commander API key (shown once, store it securely):\n  ${key}\n`);
}

// Ed25519 key that signs every station command. Created (mode 0600) on first run; back it up.
const signer = loadOrCreateSigner(process.env.FP_SIGNING_KEY_PATH ?? './data/command-signing-key.pem');

// Optional HTTPS + station client certificates (mTLS). API keys keep working alongside.
const { FP_TLS_CERT, FP_TLS_KEY, FP_CA_CERT } = process.env;
const ca = FP_CA_CERT ? new X509Certificate(readFileSync(FP_CA_CERT)) : undefined;
const https = FP_TLS_CERT && FP_TLS_KEY
  ? {
      cert: readFileSync(FP_TLS_CERT),
      key: readFileSync(FP_TLS_KEY),
      ...(FP_CA_CERT ? { ca: readFileSync(FP_CA_CERT), requestCert: true, rejectUnauthorized: false } : {}),
      minVersion: 'TLSv1.3',
    }
  : undefined;
if (ca && !https) console.warn('[warn] FP_CA_CERT is set but TLS is off: certificates can be registered but not used to authenticate');

const px4 = { allowRemote: process.env.FP_PX4_ALLOW_REMOTE === '1', bridge: null as Px4Bridge | null };
const app = buildApp(db, { logger: true, signer, ca, https, px4, authThrottle: authThrottleFromConfig(cfg), ontology });
if (process.env.FP_PX4_ENABLED === '1') {
  px4.bridge = await startPx4Bridge(db, {
    allowRemote: px4.allowRemote,
    pollMs: cfg.FP_PX4_POLL_MS,
    log: (obj, msg) => app.log.warn(obj, msg),
  });
}
app.log.info({ keyId: signer.keyId, tls: !!https, mtls: !!(https && ca), px4: !!px4.bridge }, 'command signing key loaded');
const timer = setInterval(() => {
  try {
    const r = sweep(db);
    if (r.recalled.length || r.stationsOffline.length) app.log.warn({ sweep: r }, 'safety sweep actions');
  } catch (err) {
    app.log.error(err, 'sweep failed');
  }
}, SWEEP_MS);

// Raw telemetry is high-volume; keep it for a bounded window (mission/state history stays in the ledger).
const RETENTION_DAYS = cfg.FP_TELEMETRY_RETENTION_DAYS;
const retention = setInterval(() => {
  try {
    const removed = pruneTelemetry(db, new Date(Date.now() - RETENTION_DAYS * 86_400_000));
    if (removed) app.log.info({ removed }, 'pruned telemetry');
  } catch (err) {
    app.log.error(err, 'telemetry prune failed');
  }
}, 10 * 60_000);

// With ENC_VOLUME_KEY set the database lives in memory; reseal it regularly so a crash loses little.
const checkpoint = setInterval(() => {
  try {
    checkpointDb(db);
  } catch (err) {
    app.log.error(err, 'database checkpoint failed');
  }
}, CHECKPOINT_MS);

let stopping = false;
const shutdown = async () => {
  if (stopping) return; // a second signal must not close the database twice
  stopping = true;
  clearInterval(checkpoint);
  clearInterval(timer);
  clearInterval(retention);
  if (px4.bridge) await px4.bridge.close();
  await app.close();
  ontology.close();
  // With ENC_VOLUME_KEY set, closeDb reseals the database to disk (inf512-v1 XTS+HMAC) before closing.
  closeDb(db);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.listen({ port: PORT, host: HOST });
