import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, safeLimit } from '../src/db.ts';
import { listCommands } from '../src/commands.ts';
import { track } from '../src/domain/fleet.ts';

test('safeLimit clamps to a whole number >= 0', () => {
  assert.equal(safeLimit(-1), 0);
  assert.equal(safeLimit(Number.NaN), 0);
  assert.equal(safeLimit(Number.POSITIVE_INFINITY), 0);
  assert.equal(safeLimit(2.9), 2);
  assert.equal(safeLimit(5), 5);
});

test('listCommands and track never treat a negative limit as unlimited', () => {
  const db = openDb();
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare("INSERT INTO aircraft (id, serial, state, created_at) VALUES ('a1','s1','docked','t')").run();
  const ins = db.prepare('INSERT INTO telemetry (aircraft_id, ts, lat, lon, alt_m, battery_pct) VALUES (?,?,?,?,?,?)');
  for (let i = 0; i < 3; i++) ins.run('a1', `2026-01-0${i + 1}T00:00:00.000Z`, 0, 0, 10, 90);
  const cmd = db.prepare("INSERT INTO station_commands (id, station_id, counter, kind, body, sig, created_at) VALUES (?, 'st', ?, 'k', '{}', 's', 't')");
  for (let i = 1; i <= 3; i++) cmd.run(`c${i}`, i);
  assert.deepEqual(track(db, 'a1', undefined, -1), []);
  assert.equal(track(db, 'a1', undefined, 2).length, 2);
  assert.deepEqual(listCommands(db, 'st', 0, -1), []);
  assert.equal(listCommands(db, 'st', 0, 2).length, 2);
});
