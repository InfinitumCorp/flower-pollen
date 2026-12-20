import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createStation, recordCapture } from '../src/domain/fleet.ts';

test('createStation rejects impossible coordinates and bay counts', () => {
  const db = openDb();
  const base = { callsign: 'S1', kind: 'fixed' as const, lat: 0, lon: 0, bayCount: 4 };
  for (const bad of [{ lat: 91 }, { lat: Number.NaN }, { lon: -181 }, { lon: Infinity }, { bayCount: 0 }, { bayCount: 2.5 }, { bayCount: 1025 }]) {
    assert.throws(() => createStation(db, 'x', { ...base, ...bad }), /must be/);
  }
  assert.ok(createStation(db, 'x', base));
});

test('recordCapture rejects invalid byte counts before touching the db', () => {
  const db = openDb();
  const input = { aircraftId: 'a', stationId: 's', uri: 'https://x/y', sha256: '0'.repeat(64) };
  for (const bytes of [-1, 1.5, Number.NaN, Infinity, 2 ** 60]) {
    assert.throws(() => recordCapture(db, 'x', { ...input, bytes }), /bytes must be/);
  }
});
