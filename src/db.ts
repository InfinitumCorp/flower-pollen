import { DatabaseSync } from 'node:sqlite';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { encVolumeKey, isSealedVolume, openVolumeFile, sealVolumeFile } from './secrets.ts';
import { discard, flush } from './events.ts';

export type DB = DatabaseSync;
export type Row = Record<string, any>;

const API_KEYS_DDL = `
CREATE TABLE IF NOT EXISTS api_keys (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  key_hash    TEXT NOT NULL UNIQUE,
  role        TEXT NOT NULL CHECK (role IN ('commander','operator','station','auditor','agent')),
  station_id  TEXT REFERENCES stations(id),
  revoked_at  TEXT,
  created_at  TEXT NOT NULL
);`;

const SCHEMA = `${API_KEYS_DDL}

-- Flower(TM) base stations
CREATE TABLE IF NOT EXISTS stations (
  id           TEXT PRIMARY KEY,
  callsign     TEXT NOT NULL UNIQUE,
  kind         TEXT NOT NULL CHECK (kind IN ('fixed','portable')),
  lat          REAL NOT NULL,
  lon          REAL NOT NULL,
  bay_count    INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online','degraded','offline')),
  firmware     TEXT,
  last_seen_at TEXT,
  created_at   TEXT NOT NULL
);

-- POLLEN(TM) aircraft
CREATE TABLE IF NOT EXISTS aircraft (
  id           TEXT PRIMARY KEY,
  serial       TEXT NOT NULL UNIQUE,
  station_id   TEXT REFERENCES stations(id),
  bay          INTEGER,
  state        TEXT NOT NULL,
  battery_pct  REAL NOT NULL DEFAULT 0,
  cycle_count  INTEGER NOT NULL DEFAULT 0,
  health_pct   REAL NOT NULL DEFAULT 100,
  firmware     TEXT,
  mission_id   TEXT REFERENCES missions(id),
  last_lat     REAL,
  last_lon     REAL,
  last_alt_m   REAL,
  last_seen_at TEXT,
  created_at   TEXT NOT NULL,
  quarantined  INTEGER NOT NULL DEFAULT 0, -- firmware hash mismatch not yet cleared
  last_fix_at  TEXT     -- time of the point behind last_lat/last_lon, never later than its receipt
);
CREATE UNIQUE INDEX IF NOT EXISTS aircraft_bay ON aircraft(station_id, bay) WHERE bay IS NOT NULL;

CREATE TABLE IF NOT EXISTS missions (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  status             TEXT NOT NULL,
  station_id         TEXT NOT NULL REFERENCES stations(id),
  area               TEXT NOT NULL,   -- JSON ring [[lon,lat],...]
  no_go              TEXT NOT NULL,   -- JSON array of rings
  min_alt_m          REAL NOT NULL,
  max_alt_m          REAL NOT NULL,
  max_duration_s     INTEGER NOT NULL,
  cell_size_m        REAL NOT NULL,
  h3_res             INTEGER NOT NULL,
  requested_aircraft INTEGER NOT NULL,
  created_by         TEXT NOT NULL,
  approved_by        TEXT,
  created_at         TEXT NOT NULL,
  approved_at        TEXT,
  started_at         TEXT,
  ended_at           TEXT
);

CREATE TABLE IF NOT EXISTS mission_cells (
  mission_id  TEXT NOT NULL REFERENCES missions(id),
  cell_id     INTEGER NOT NULL,
  h3          TEXT NOT NULL,       -- H3 hexagon index
  lon         REAL NOT NULL,
  lat         REAL NOT NULL,
  status      TEXT NOT NULL DEFAULT 'unassigned' CHECK (status IN ('unassigned','assigned','covered')),
  aircraft_id TEXT REFERENCES aircraft(id),
  PRIMARY KEY (mission_id, cell_id)
);

CREATE TABLE IF NOT EXISTS telemetry (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  aircraft_id TEXT NOT NULL REFERENCES aircraft(id),
  mission_id  TEXT,
  ts          TEXT NOT NULL,
  lat         REAL NOT NULL,
  lon         REAL NOT NULL,
  alt_m       REAL NOT NULL,
  battery_pct REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS telemetry_aircraft_ts ON telemetry(aircraft_id, ts);
CREATE INDEX IF NOT EXISTS telemetry_ts ON telemetry(ts);

CREATE TABLE IF NOT EXISTS alerts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  kind            TEXT NOT NULL,
  severity        TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
  aircraft_id     TEXT,
  mission_id      TEXT,
  station_id      TEXT,
  detail          TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  acknowledged_by TEXT,
  acknowledged_at TEXT
);

CREATE TABLE IF NOT EXISTS firmware_releases (
  id          TEXT PRIMARY KEY,
  target      TEXT NOT NULL CHECK (target IN ('station','aircraft')),
  version     TEXT NOT NULL,
  sha256      TEXT NOT NULL,
  attested_by TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  UNIQUE (target, version)
);

-- Manifests for data offloaded by Flower(TM) to Cumulus://Cloud(TM)
CREATE TABLE IF NOT EXISTS captures (
  id          TEXT PRIMARY KEY,
  aircraft_id TEXT NOT NULL REFERENCES aircraft(id),
  station_id  TEXT NOT NULL REFERENCES stations(id),
  mission_id  TEXT,
  uri         TEXT NOT NULL,
  sha256      TEXT NOT NULL,
  bytes       INTEGER NOT NULL,
  created_at  TEXT NOT NULL
);

-- Signed orders to Flower(TM) stations; counter is per station and only increases
CREATE TABLE IF NOT EXISTS station_commands (
  id          TEXT PRIMARY KEY,
  station_id  TEXT NOT NULL REFERENCES stations(id),
  counter     INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  body        TEXT NOT NULL,
  sig         TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  acked_at    TEXT,
  ack_status  TEXT CHECK (ack_status IN ('executed','rejected')),
  ack_detail  TEXT,
  UNIQUE (station_id, counter)
);

-- mTLS client certificates issued by the internal CA (e.g. cfssl) to Flower(TM) stations
CREATE TABLE IF NOT EXISTS device_certs (
  fingerprint TEXT PRIMARY KEY,       -- sha256 of DER, uppercase hex with colons (Node format)
  serial      TEXT NOT NULL,
  subject     TEXT NOT NULL,
  station_id  TEXT NOT NULL REFERENCES stations(id),
  not_before  TEXT NOT NULL,
  not_after   TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  revoked_at  TEXT
);

-- PX4 vehicles bound to POLLEN(TM) aircraft. The autopilot is external; this is only the binding.
CREATE TABLE IF NOT EXISTS px4_links (
  id          TEXT PRIMARY KEY,
  aircraft_id TEXT NOT NULL UNIQUE REFERENCES aircraft(id),
  endpoint    TEXT NOT NULL,
  system_id   INTEGER,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
-- One unbound listener per endpoint. Bound links on the same endpoint need distinct system ids.
CREATE UNIQUE INDEX IF NOT EXISTS px4_links_endpoint_sys
  ON px4_links(endpoint, system_id) WHERE system_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS px4_links_endpoint_unbound
  ON px4_links(endpoint) WHERE system_id IS NULL;

-- What the PX4 bridge did with a signed station command. The Flower(TM) ack is separate.
CREATE TABLE IF NOT EXISTS px4_dispatches (
  command_id  TEXT NOT NULL REFERENCES station_commands(id),
  aircraft_id TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('sent','rejected')),
  detail      TEXT,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (command_id, aircraft_id)
);

-- 3D occupancy maps (LiDAR + sonar). Leaf voxels are log-odds; the octree is rebuilt on load.
CREATE TABLE IF NOT EXISTS occupancy_maps (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  mission_id    TEXT,
  station_id    TEXT,
  origin_lat    REAL NOT NULL,
  origin_lon    REAL NOT NULL,
  origin_alt_m  REAL NOT NULL,
  resolution_m  REAL NOT NULL,
  sources       TEXT NOT NULL DEFAULT '[]',
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS occupancy_voxels (
  map_id   TEXT NOT NULL REFERENCES occupancy_maps(id),
  ix       INTEGER NOT NULL,
  iy       INTEGER NOT NULL,
  iz       INTEGER NOT NULL,
  log_odds REAL NOT NULL,
  PRIMARY KEY (map_id, ix, iy, iz)
);

-- Last registered sweep per aircraft, used as the ICP target and as the ownship pose.
CREATE TABLE IF NOT EXISTS map_scans (
  map_id      TEXT NOT NULL REFERENCES occupancy_maps(id),
  aircraft_id TEXT NOT NULL REFERENCES aircraft(id),
  points_json TEXT NOT NULL,
  pose_json   TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (map_id, aircraft_id)
);

CREATE TABLE IF NOT EXISTS sonar_windows (
  map_id      TEXT NOT NULL REFERENCES occupancy_maps(id),
  aircraft_id TEXT NOT NULL REFERENCES aircraft(id),
  beam_id     TEXT NOT NULL,
  ranges_json TEXT NOT NULL,
  PRIMARY KEY (map_id, aircraft_id, beam_id)
);

CREATE TABLE IF NOT EXISTS avoidance_advisories (
  map_id        TEXT NOT NULL REFERENCES occupancy_maps(id),
  aircraft_id   TEXT NOT NULL REFERENCES aircraft(id),
  advisory_json TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (map_id, aircraft_id)
);

-- Sensor check-in countdown (cFS HS rule). A fault here is an advisory, not a reset.
CREATE TABLE IF NOT EXISTS sensor_monitors (
  map_id      TEXT NOT NULL,
  aircraft_id TEXT NOT NULL,
  sensor      TEXT NOT NULL CHECK (sensor IN ('lidar','sonar')),
  countdown   INTEGER NOT NULL,
  cycle_count INTEGER NOT NULL,
  PRIMARY KEY (map_id, aircraft_id, sensor)
);

-- ARGUS survey requests. Accepting one creates a draft mission and nothing else.
CREATE TABLE IF NOT EXISTS survey_tasks (
  id           TEXT PRIMARY KEY,
  external_id  TEXT NOT NULL UNIQUE,
  source       TEXT NOT NULL CHECK (source = 'argus'),
  kind         TEXT NOT NULL CHECK (kind = 'survey'),
  mission_id   TEXT NOT NULL REFERENCES missions(id),
  station_id   TEXT NOT NULL REFERENCES stations(id),
  note         TEXT,
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

-- Fleet position reports and survey-task status posts. The payload is not a command.
CREATE TABLE IF NOT EXISTS external_deliveries (
  id           TEXT PRIMARY KEY,
  channel      TEXT NOT NULL CHECK (channel IN ('odin-fleet','argus-task')),
  ref_id       TEXT,
  created_at   TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  delivery     TEXT NOT NULL CHECK (delivery IN ('stored','posted','failed'))
);

-- What was handed to ODIN / ARGUS. The payload is the feed bundle, not a command.
CREATE TABLE IF NOT EXISTS map_publications (
  id           TEXT PRIMARY KEY,
  map_id       TEXT NOT NULL REFERENCES occupancy_maps(id),
  created_at   TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  delivery     TEXT NOT NULL CHECK (delivery IN ('stored','posted','failed'))
);

-- Append-only, hash-chained record (local stand-in for Firmament Network(TM) anchoring)
CREATE TABLE IF NOT EXISTS ledger (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        TEXT NOT NULL,
  actor     TEXT NOT NULL,
  type      TEXT NOT NULL,
  payload   TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash      TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
`;

export function openDb(path = ':memory:'): DB {
  let db: DB;
  if (volumeEncryptionActive(path)) {
    // Whole-file at-rest sealing (inf512-v1 XTS+HMAC, ENC_VOLUME_KEY): the DB lives in memory while
    // the process runs and is resealed to disk by checkpointDb()/closeDb().
    const buf = readVolumeFileForDb(path); // before creating the in-memory DB, so a failure leaks nothing
    db = new DatabaseSync(':memory:');
    if (buf) db.deserialize(buf);
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    (db as VolumeDb)[VOLUME] = { path, savedChanges: 0, savedCommand: 0 };
  } else {
    db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  }
  db.exec(SCHEMA);
  migrate(db);
  // Seal straight away: a new database exists on disk from the start, and a plaintext one is migrated now.
  saveVolume(db);
  return db;
}

interface Volume {
  path: string;
  /** total_changes() and newest station command as of the last sealed snapshot on disk. */
  savedChanges: number;
  savedCommand: number;
}
interface VolumeDb { [VOLUME]?: Volume }

/** Symbol under which openDb stashes the state of a volume-sealed database. */
const VOLUME = Symbol('fp.volume');

/** True when whole-file at-rest encryption applies to this path: real file + ENC_VOLUME_KEY set. */
const volumeEncryptionActive = (path: string) => path !== ':memory:' && encVolumeKey() !== null;

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0');

/** Returns the plaintext database image for a sealed or legacy plaintext file, or null for a new one. */
function readVolumeFileForDb(path: string): Buffer | null {
  if (!existsSync(path)) return null;
  try {
    let data = readFileSync(path);
    if (data.length === 0) return null;
    if (isSealedVolume(data)) return openVolumeFile(path, data);
    if (!data.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
      throw new Error('file is neither a sealed volume nor a SQLite database');
    }
    // Legacy plaintext. An in-memory database cannot open a WAL-mode image, and recent writes may
    // still be in the -wal file, so fold the WAL back into the main file before reading it.
    const legacy = new DatabaseSync(path);
    try {
      const mode = (legacy.prepare('PRAGMA journal_mode = DELETE').get() as { journal_mode: string }).journal_mode;
      if (mode !== 'delete') throw new Error('cannot leave WAL mode; is another process using the database?');
    } finally {
      legacy.close();
    }
    data = readFileSync(path);
    return data;
  } catch (err) {
    throw new Error(`cannot open encrypted database ${path}: ${(err as Error).message}`);
  }
}

const totalChanges = (db: DB) => Number((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n);
const newestCommand = (db: DB) =>
  Number((db.prepare('SELECT coalesce(max(rowid), 0) AS n FROM station_commands').get() as { n: number }).n);

/** serialize -> AES-256-XTS+HMAC seal -> fsync'd temp file -> atomic rename over the database file. */
function saveVolume(db: DB) {
  const volume = (db as VolumeDb)[VOLUME];
  if (!volume) return;
  const changes = totalChanges(db);
  const command = newestCommand(db);
  const sealed = sealVolumeFile(volume.path, Buffer.from(db.serialize()));
  const tmp = `${volume.path}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeFileSync(fd, sealed);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, volume.path);
  volume.savedChanges = changes;
  volume.savedCommand = command;
}

/**
 * Reseals a volume-encrypted database if rows changed since the last snapshot, so a crash loses at
 * most one checkpoint interval. No-op for plain databases and inside a transaction.
 * Returns true when a snapshot was written.
 */
export function checkpointDb(db: DB): boolean {
  const volume = (db as VolumeDb)[VOLUME];
  if (!volume || db.isTransaction || totalChanges(db) === volume.savedChanges) return false;
  saveVolume(db);
  return true;
}

/**
 * Checkpoints only if a station command was issued since the last snapshot. Call before handing
 * commands out: a station rejects counters it has already executed, so a counter it has seen must
 * not be rolled back by a crash.
 */
export function persistCommands(db: DB): boolean {
  const volume = (db as VolumeDb)[VOLUME];
  if (!volume || newestCommand(db) === volume.savedCommand) return false;
  return checkpointDb(db);
}

/**
 * Closes a database, resealing it to disk first when volume encryption is active for it. If sealing
 * fails the database stays open, so nothing held in memory is discarded. Returns true when a sealed
 * snapshot was written. Plain databases just close.
 */
export function closeDb(db: DB): boolean {
  const sealed = !!(db as VolumeDb)[VOLUME];
  saveVolume(db);
  db.close();
  return sealed;
}

/** Brings databases created by older versions up to the current schema. */
function migrate(db: DB) {
  migrateQuarantine(db);
  migrateLastFix(db);
  migrateAgentRole(db);
}

/** v3: aircraft.quarantined. Aircraft still in maintenance after a firmware mismatch stay quarantined. */
function migrateQuarantine(db: DB) {
  if (db.prepare(`SELECT 1 FROM pragma_table_info('aircraft') WHERE name = 'quarantined'`).get()) return;
  tx(db, () => {
    db.exec(`ALTER TABLE aircraft ADD COLUMN quarantined INTEGER NOT NULL DEFAULT 0;
      UPDATE aircraft SET quarantined = 1 WHERE state = 'maintenance'
        AND id IN (SELECT aircraft_id FROM alerts WHERE kind = 'firmware_hash_mismatch');`);
  });
}

/** v4: aircraft.last_fix_at. */
function migrateLastFix(db: DB) {
  if (db.prepare(`SELECT 1 FROM pragma_table_info('aircraft') WHERE name = 'last_fix_at'`).get()) return;
  db.exec('ALTER TABLE aircraft ADD COLUMN last_fix_at TEXT');
}

function migrateAgentRole(db: DB) {
  // v2: api_keys.role allows 'agent' (OpenClaw). SQLite can't alter a CHECK, so rebuild the table.
  const sql = (db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'api_keys'`).get() as { sql: string }).sql;
  if (sql.includes("'agent'")) return;
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`ALTER TABLE api_keys RENAME TO api_keys_v1;
        ${API_KEYS_DDL}
        INSERT INTO api_keys SELECT * FROM api_keys_v1;
        DROP TABLE api_keys_v1;`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/** Run fn inside a transaction; nested calls join the outer transaction. */
export function tx<T>(db: DB, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  let result: T;
  try {
    result = fn();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    discard();
    throw err;
  }
  flush();
  return result;
}

export const one = (db: DB, sql: string, ...params: any[]): Row | undefined =>
  db.prepare(sql).get(...params) as Row | undefined;

export const all = (db: DB, sql: string, ...params: any[]): Row[] =>
  db.prepare(sql).all(...params) as Row[];

export const run = (db: DB, sql: string, ...params: any[]) => db.prepare(sql).run(...params);

export const now = () => new Date().toISOString();

/** SQLite reads a negative LIMIT as "no limit"; clamp to a whole number >= 0 (non-finite becomes 0). */
export const safeLimit = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0);
