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

test('mission and aircraft reasons must be 1-500 character strings for non-HTTP callers', async () => {
  const m = await import('../src/domain/missions.ts');
  const db = openDb();
  const p = { id: 'u', role: 'admin' } as never;
  for (const bad of ['', '   ', 'x'.repeat(501), undefined, 5]) {
    assert.throws(() => m.rejectMission(db, p, 'x', bad as never), /reason must be/);
    assert.throws(() => m.recallMission(db, 'x', 'x', bad as never), /reason must be/);
    assert.throws(() => m.abortMission(db, p, 'x', bad as never), /reason must be/);
    assert.throws(() => m.returnAircraft(db, p, 'x', bad as never), /reason must be/);
    assert.throws(() => m.markLost(db, p, 'x', bad as never), /reason must be/);
  }
});

test('non-string mission and aircraft ids yield not-found instead of a raw driver error', async () => {
  const m = await import('../src/domain/missions.ts');
  const f = await import('../src/domain/fleet.ts');
  const db = openDb();
  for (const bad of [undefined, null, 5, {}]) {
    assert.throws(() => m.getMission(db, bad as never), /not found/i);
    assert.throws(() => f.getAircraft(db, bad as never), /not found/i);
  }
});
