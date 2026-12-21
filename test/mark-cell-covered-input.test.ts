import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { markCellCovered } from '../src/domain/missions.ts';

test('markCellCovered rejects malformed cellId and aircraftId before touching the driver', () => {
  const db = openDb();
  const p = { role: 'admin' } as never;
  for (const bad of [undefined, null, '1', 1.5, -1, NaN, {}] as unknown as number[])
    assert.throws(() => markCellCovered(db, p, 'm', bad, 'a'), /cellId must be/);
  for (const bad of [undefined, null, 7, {}, []] as unknown as string[])
    assert.throws(() => markCellCovered(db, p, 'm', 0, bad), /aircraftId must be/);
});
