import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createStation } from '../src/domain/fleet.ts';

test('createStation rejects impossible coordinates and bay counts', () => {
  const db = openDb();
  const base = { callsign: 'S1', kind: 'fixed' as const, lat: 0, lon: 0, bayCount: 4 };
  for (const bad of [{ lat: 91 }, { lat: Number.NaN }, { lon: -181 }, { lon: Infinity }, { bayCount: 0 }, { bayCount: 2.5 }, { bayCount: 1025 }]) {
    assert.throws(() => createStation(db, 'x', { ...base, ...bad }), /must be/);
  }
  assert.ok(createStation(db, 'x', base));
});
