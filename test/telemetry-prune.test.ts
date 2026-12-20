import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { pruneTelemetry } from '../src/domain/fleet.ts';

test('pruneTelemetry deletes only rows strictly older than the cutoff and reports the count', () => {
  const db = openDb();
  db.exec('PRAGMA foreign_keys = OFF'); // rows below need no aircraft; only the ts filter is under test
  const ins = db.prepare('INSERT INTO telemetry (aircraft_id, ts, lat, lon, alt_m, battery_pct) VALUES (?,?,?,?,?,?)');
  for (const ts of ['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z']) {
    ins.run('a1', ts, 0, 0, 10, 90);
  }
  const cutoff = new Date('2026-01-02T00:00:00.000Z');
  assert.equal(pruneTelemetry(db, cutoff), 1, 'only the row before the cutoff goes');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM telemetry').get() as { n: number }).n, 2);
  assert.equal(pruneTelemetry(db, cutoff), 0, 'second run is a no-op');
  assert.equal(pruneTelemetry(db, new Date('2027-01-01T00:00:00.000Z')), 2);
});

test('pruneTelemetry rejects an invalid cutoff date and deletes nothing', () => {
  const db = openDb();
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare('INSERT INTO telemetry (aircraft_id, ts, lat, lon, alt_m, battery_pct) VALUES (?,?,?,?,?,?)')
    .run('a1', '2026-01-01T00:00:00.000Z', 0, 0, 10, 90);
  assert.throws(() => pruneTelemetry(db, new Date(NaN)), RangeError);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM telemetry').get() as { n: number }).n, 1);
});
