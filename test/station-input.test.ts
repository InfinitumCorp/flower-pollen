import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createStation, recordCapture, registerAircraft, stationHeartbeat } from '../src/domain/fleet.ts';

test('createStation rejects impossible coordinates and bay counts', () => {
  const db = openDb();
  const base = { callsign: 'S1', kind: 'fixed' as const, lat: 0, lon: 0, bayCount: 4 };
  for (const bad of [{ lat: 91 }, { lat: Number.NaN }, { lon: -181 }, { lon: Infinity }, { bayCount: 0 }, { bayCount: 2.5 }, { bayCount: 1025 }]) {
    assert.throws(() => createStation(db, 'x', { ...base, ...bad }), /must be/);
  }
  assert.ok(createStation(db, 'x', base));
});

test('createStation rejects blank callsigns and unknown kinds with a clear error', () => {
  const db = openDb();
  const base = { callsign: 'S9', kind: 'fixed' as const, lat: 0, lon: 0, bayCount: 4 };
  for (const callsign of ['', '   ', 'x'.repeat(65)]) {
    assert.throws(() => createStation(db, 'x', { ...base, callsign }), /callsign must be/);
  }
  assert.throws(() => createStation(db, 'x', { ...base, kind: 'mobile' as never }), /kind must be/);
});

test('recordCapture rejects invalid byte counts before touching the db', () => {
  const db = openDb();
  const input = { aircraftId: 'a', stationId: 's', uri: 'https://x/y', sha256: '0'.repeat(64) };
  for (const bytes of [-1, 1.5, Number.NaN, Infinity, 2 ** 60]) {
    assert.throws(() => recordCapture(db, 'x', { ...input, bytes }), /bytes must be/);
  }
});

test('registerAircraft rejects blank serials and stationHeartbeat rejects bad status', () => {
  const db = openDb();
  const st = createStation(db, 'x', { callsign: 'S2', kind: 'fixed', lat: 0, lon: 0, bayCount: 2 });
  for (const serial of ['', '   ', 'x'.repeat(129)]) {
    assert.throws(() => registerAircraft(db, 'x', { serial, stationId: st.id, bay: 0 }), /serial must be/);
  }
  assert.throws(() => stationHeartbeat(db, 'x', st.id, 'offline' as never), /status must be/);
  assert.ok(registerAircraft(db, 'x', { serial: 'A1', stationId: st.id, bay: 0 }));
});
