import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missionItemIntPayload } from '../src/px4/mavlink.ts';

const ok = { seq: 1, lat: 47.5, lon: 8.5, altM: 30, targetSystem: 1 };

test('missionItemIntPayload encodes a valid waypoint', () => {
  const buf = missionItemIntPayload(ok);
  assert.equal(buf.readInt32LE(16), 475000000);
  assert.equal(buf.readInt32LE(20), 85000000);
});

test('missionItemIntPayload rejects NaN/out-of-range coordinates instead of encoding 0,0', () => {
  assert.throws(() => missionItemIntPayload({ ...ok, lat: NaN }), RangeError);
  assert.throws(() => missionItemIntPayload({ ...ok, lon: Infinity }), RangeError);
  assert.throws(() => missionItemIntPayload({ ...ok, lat: 91 }), RangeError);
  assert.throws(() => missionItemIntPayload({ ...ok, lon: -181 }), RangeError);
  assert.throws(() => missionItemIntPayload({ ...ok, altM: NaN }), RangeError);
});
