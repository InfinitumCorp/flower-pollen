import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { attestFirmware, recordCapture, reportFirmwareInstall, listFirmware, transitionAircraft, setMaintenance } from '../src/domain/fleet.ts';

const bad = ['', 'abc', 'A'.repeat(64), 'g'.repeat(64), '0'.repeat(63)];

test('non-HTTP callers cannot store malformed sha256 values', () => {
  const db = openDb();
  for (const sha256 of bad) {
    assert.throws(() => attestFirmware(db, 'x', { target: 'station', version: '1', sha256 }), /sha256 must be/);
    assert.throws(() => reportFirmwareInstall(db, 'x', 'a', '1', sha256), /sha256 must be/);
    assert.throws(() => recordCapture(db, 'x', { aircraftId: 'a', stationId: 's', uri: 'u', sha256, bytes: 1 }), /sha256 must be/);
  }
  assert.equal(listFirmware(db).length, 0);
  assert.ok(attestFirmware(db, 'x', { target: 'station', version: '1', sha256: 'a'.repeat(64) }));
});

test('attestFirmware rejects invalid target and version for non-HTTP callers', () => {
  const db = openDb();
  const sha256 = 'a'.repeat(64);
  assert.throws(() => attestFirmware(db, 'x', { target: 'drone' as any, version: '1', sha256 }), /target must be/);
  assert.throws(() => attestFirmware(db, 'x', { target: 'station', version: '  ', sha256 }), /version must be/);
  assert.throws(() => attestFirmware(db, 'x', { target: 'station', version: 'v'.repeat(65), sha256 }), /version must be/);
  assert.throws(() => attestFirmware(db, 'x', { target: 'station', version: undefined as any, sha256 }), /version must be/);
});

test('transitionAircraft rejects unknown target states with a clear error', () => {
  const db = openDb();
  assert.throws(() => transitionAircraft(db, 'x', 'a', 'bogus' as any), /unknown aircraft state/);
  assert.throws(() => transitionAircraft(db, 'x', 'a', 'constructor' as any), /unknown aircraft state/);
});

test('recordCapture rejects invalid uri for non-HTTP callers', () => {
  const db = openDb();
  const sha256 = 'a'.repeat(64);
  for (const uri of ['', undefined, 5, 'x'.repeat(2049)]) {
    assert.throws(() => recordCapture(db, 'x', { aircraftId: 'a', stationId: 's', uri: uri as any, sha256, bytes: 1 }), /uri must be/);
  }
});

test('setMaintenance rejects an unknown action instead of silently exiting maintenance', () => {
  const db = openDb();
  for (const action of ['bogus', undefined, 'ENTER']) {
    assert.throws(() => setMaintenance(db, { role: 'operator' }, 'x', 'a', action as any), /action must be/);
  }
});
