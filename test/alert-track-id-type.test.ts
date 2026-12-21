import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { raiseAlert, track } from '../src/domain/fleet.ts';

test('raiseAlert rejects non-string related ids with a clear error', () => {
  const db = openDb();
  for (const bad of [7, {}, []] as unknown as string[]) {
    for (const key of ['aircraftId', 'missionId', 'stationId']) {
      assert.throws(() => raiseAlert(db, { kind: 'k', severity: 'info', detail: 'd', [key]: bad }), new RegExp(key));
    }
  }
  raiseAlert(db, { kind: 'k', severity: 'info', detail: 'd', aircraftId: null });
});

test('track rejects a non-string missionId filter before touching the driver', () => {
  const db = openDb();
  assert.throws(() => track(db, 'nope', 7 as unknown as string), /aircraft/i);
});
