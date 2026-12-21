import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { getMap, listVoxels } from '../src/domain/maps.ts';
import { getSurveyTask } from '../src/domain/tasking.ts';

test('non-string map and task ids are reported as not found, not a raw driver error', () => {
  const db = openDb();
  const p = { role: 'admin' } as never;
  for (const bad of [undefined, null, 7, {}, []] as unknown as string[]) {
    assert.throws(() => getMap(db, bad), /map/i);
    assert.throws(() => listVoxels(db, bad, 10), /map/i);
    assert.throws(() => getSurveyTask(db, p, bad), /survey task/i);
  }
});
