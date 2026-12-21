import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { getStationRow, stationHeartbeat, registerAircraft } from '../src/domain/fleet.ts';

test('non-string station ids are reported as not found, not a raw driver error', () => {
  const db = openDb();
  for (const bad of [undefined, null, 7, {}, []] as unknown as string[]) {
    assert.throws(() => getStationRow(db, bad), /station/i);
    assert.throws(() => stationHeartbeat(db, 'x', bad, 'online'), /station/i);
    assert.throws(() => registerAircraft(db, 'x', { serial: 's', stationId: bad, bay: 0 }), /station/i);
  }
});
