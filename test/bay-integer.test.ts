import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createStation, registerAircraft } from '../src/domain/fleet.ts';

test('bay must be an integer: NaN and fractional bays are rejected before the occupancy check', () => {
  const db = openDb();
  const st = createStation(db, 'x', { callsign: 'S1', kind: 'fixed', lat: 0, lon: 0, bayCount: 4 });
  for (const bad of [Number.NaN, 1.5, -1, 4]) {
    assert.throws(() => registerAircraft(db, 'x', { serial: 'A1', stationId: st.id, bay: bad }), /bay must be/);
  }
});
