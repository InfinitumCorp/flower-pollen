import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { reportDockedStatus, dockAircraft } from '../src/domain/fleet.ts';

test('docked status and dock reject out-of-range or non-finite percentages before touching the db', () => {
  const db = openDb();
  for (const bad of [-1, 101, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => reportDockedStatus(db, 'x', 'a1', { batteryPct: bad }), /batteryPct/);
    assert.throws(() => reportDockedStatus(db, 'x', 'a1', { batteryPct: 50, healthPct: bad }), /healthPct/);
    assert.throws(() => dockAircraft(db, 'x', 'a1', { stationId: 's', bay: 0, batteryPct: bad }), /batteryPct/);
  }
});
