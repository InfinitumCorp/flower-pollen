import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { stationHeartbeat, registerAircraft, attestFirmware, recordCapture, reportFirmwareInstall, acknowledgeAlert, listFirmware, transitionAircraft, setMaintenance, reportDockedStatus } from '../src/domain/fleet.ts';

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

test('reportFirmwareInstall rejects invalid version and acknowledgeAlert rejects invalid id', () => {
  const db = openDb();
  for (const v of ['', '  ', undefined, 5, 'v'.repeat(65)]) {
    assert.throws(() => reportFirmwareInstall(db, 'x', 'a', v as any, 'a'.repeat(64)), /version must be/);
  }
  for (const id of [NaN, 1.5, 0, -1, '1', undefined]) {
    assert.throws(() => acknowledgeAlert(db, 'x', id as any), /alert id must be/);
  }
});

test('stationHeartbeat and registerAircraft reject malformed optional firmware', () => {
  const db = openDb();
  for (const fw of ['', '  ', 5, {}, 'v'.repeat(65)]) {
    assert.throws(() => stationHeartbeat(db, 'x', 's', 'online', fw as any), /firmware must be/);
    assert.throws(() => registerAircraft(db, 'x', { serial: 'S1', stationId: 's', bay: 1, firmware: fw as any }), /firmware must be/);
  }
});

test('reportDockedStatus rejects states a station may not set (e.g. maintenance, airborne)', () => {
  const db = openDb();
  for (const state of ['maintenance', 'airborne', 'bogus', 5]) {
    assert.throws(() => reportDockedStatus(db, 'x', 'a', { batteryPct: 50, state: state as any }), /state must be/);
  }
});
