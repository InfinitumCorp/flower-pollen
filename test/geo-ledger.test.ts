import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidCell, getResolution } from 'h3-js';
import { areaM2, centroid, coverageCells, h3ResolutionFor, haversineM, normalizeRing, pointInRing, type Ring } from '../src/geo.ts';
import { openDb, tx } from '../src/db.ts';
import { GENESIS, list, record, verify } from '../src/ledger.ts';

// ~1 km square near 0,0
const square: Ring = [[0, 0], [0.009, 0], [0.009, 0.009], [0, 0.009]];

test('pointInRing', () => {
  assert.equal(pointInRing([0.004, 0.004], square), true);
  assert.equal(pointInRing([0.02, 0.004], square), false);
});

test('haversine ~1 km per 0.009° at equator', () => {
  const d = haversineM([0, 0], [0.009, 0]);
  assert.ok(d > 990 && d < 1010, `got ${d}`);
});

test('h3ResolutionFor picks the hexagon size nearest the requested cell size', () => {
  assert.equal(h3ResolutionFor(120), 10); // global average: res 10 ≈ 123 m
  assert.equal(h3ResolutionFor(45), 11);  // res 11 ≈ 46 m
  assert.equal(h3ResolutionFor(1), 13);   // clamped
  assert.equal(h3ResolutionFor(106, [0.0045, 0.0045]), 10); // res 10 cells near 0,0 are ≈ 106 m
});

test('h3ResolutionFor and coverageCells refuse non-positive or non-finite cell sizes', () => {
  for (const bad of [0, -5, NaN, Infinity]) {
    assert.throws(() => h3ResolutionFor(bad), RangeError);
    assert.throws(() => coverageCells(square, [], bad), RangeError);
  }
});

test('coverageCells tiles the area with H3 hexagons and excludes no-go zones', () => {
  const { res, cells: all } = coverageCells(square, [], 100);
  assert.equal(res, 10);
  // ~997,000 m² / ~11,200 m² per res-10 hexagon at this location ≈ 89
  assert.ok(all.length >= 80 && all.length <= 98, `got ${all.length}`);
  assert.ok(all.every((c) => isValidCell(c.h3) && getResolution(c.h3) === 10));
  assert.equal(new Set(all.map((c) => c.h3)).size, all.length);
  assert.deepEqual(all.map((c) => c.id), all.map((_, i) => i));

  const noGo: Ring = [[0, 0], [0.0045, 0], [0.0045, 0.0045], [0, 0.0045]]; // one quarter
  const { cells: some } = coverageCells(square, [noGo], 100);
  assert.ok(Math.abs(some.length - all.length * 0.75) <= 6, `got ${some.length} of ${all.length}`);
  assert.ok(some.every((c) => !pointInRing(c.center, noGo)));
});

test('coverageCells refuses oversized plans', () => {
  assert.throws(() => coverageCells([[0, 0], [1, 0], [1, 1], [0, 1]], [], 10), RangeError);
});

test('normalizeRing strips closing vertex and rejects degenerate polygons', () => {
  assert.equal(normalizeRing([...square, square[0]]).length, 4);
  assert.throws(() => normalizeRing([[0, 0], [1, 1], [2, 2]]), /no area/);
});

test('ledger is hash-chained, append-only and detects tampering', () => {
  const db = openDb();
  tx(db, () => { record(db, 'a', 'x', { n: 1 }); record(db, 'a', 'y', { n: 2 }); });
  const v = verify(db);
  assert.equal(v.ok, true);
  assert.throws(() => db.exec(`UPDATE ledger SET payload = '{"n":9}' WHERE seq = 1`), /append-only/);
  assert.throws(() => db.exec('DELETE FROM ledger'), /append-only/);
  // Bypass the triggers to simulate an out-of-band edit and confirm verification catches it.
  db.exec('DROP TRIGGER ledger_no_update');
  db.exec(`UPDATE ledger SET payload = '{"n":9}' WHERE seq = 1`);
  assert.deepEqual(verify(db), { ok: false, brokenAt: 1 });
});

test('normalizeRing rejects malformed rings with RangeError instead of TypeError', () => {
  for (const bad of [null, 'abc', [null, [0, 0], [1, 1]], [['1', '2'], [0, 0], [1, 1]], [[0], [1, 1], [2, 2]]]) {
    assert.throws(() => normalizeRing(bad as never), RangeError);
  }
});

test('coverageCells refuses malformed areas and no-go zones with RangeError', () => {
  assert.throws(() => coverageCells([], [], 100), RangeError);
  assert.throws(() => coverageCells(square, 'x' as never, 100), RangeError);
  assert.throws(() => coverageCells(square, [[[0, 0]]], 100), RangeError);
});

test('normalizeRing rejects out-of-range and non-finite coordinates', () => {
  for (const bad of [[181, 0], [0, 91], [0, -90.5], [NaN, 0], [0, Infinity]]) {
    assert.throws(() => normalizeRing([[0, 0], [0.01, 0], bad as [number, number]]), RangeError);
  }
});

test('coverageCells is deterministic and treats closed and open rings alike', () => {
  const open = coverageCells(square, [], 100);
  const closed = coverageCells([...square, square[0]], [], 100);
  assert.deepEqual(closed, open);
  assert.deepEqual(coverageCells(square, [], 100), open);
});

test('normalizeRing rejects rings that wrap the antimeridian', () => {
  const wrap: Ring = [[179.999, 0], [-179.999, 0], [-179.999, 0.001], [179.999, 0.001]];
  assert.throws(() => normalizeRing(wrap), /antimeridian/);
  assert.throws(() => coverageCells(wrap, [], 10), /antimeridian/);
});

test('areaM2 is winding-independent and matches a known size', () => {
  const sq: Ring = [[0, 0], [0.001, 0], [0.001, 0.001], [0, 0.001]];
  const a = areaM2(sq);
  assert.equal(a, areaM2([...sq].reverse()));
  // ~111 m x ~110 m at the equator
  assert.ok(a > 12_000 && a < 12_600, `area ${a}`);
});

test('pointInRing treats open and closed rings alike and excludes outside points', () => {
  const sq: Ring = [[0, 0], [1, 0], [1, 1], [0, 1]];
  for (const ring of [sq, [...sq, sq[0]]]) {
    assert.equal(pointInRing([0.5, 0.5], ring), true);
    assert.equal(pointInRing([1.5, 0.5], ring), false);
    assert.equal(pointInRing([0.5, -0.1], ring), false);
  }
});

test('haversineM is finite for antipodal points', () => {
  for (const b of [[180, 0], [0, 90], [-179.9999999, 0.0000001]] as [number, number][]) {
    assert.ok(Number.isFinite(haversineM([0, 0], b)));
  }
  assert.ok(Math.abs(haversineM([0, 0], [180, 0]) - Math.PI * 6_371_000) < 1);
});

test('ledger list pages by seq, round-trips payloads and links entries; empty ledger verifies', () => {
  const db = openDb();
  assert.deepEqual(verify(db), { ok: true, entries: 0, head: GENESIS });
  tx(db, () => { for (let n = 1; n <= 3; n++) record(db, 'a', 't', { n }); });
  const all3 = list(db);
  assert.deepEqual(all3.map((e) => e.seq), [1, 2, 3]);
  assert.equal(all3[0].prevHash, GENESIS);
  assert.equal(all3[1].prevHash, all3[0].hash);
  assert.deepEqual(list(db, 1, 1).map((e) => e.payload), [{ n: 2 }]);
  assert.deepEqual(list(db, 3), []);
  // A negative LIMIT would mean "unlimited" in SQLite; it must yield no rows instead.
  assert.deepEqual(list(db, 0, -1), []);
  assert.deepEqual(list(db, 0, Number.NaN), []);
  assert.equal(list(db, 0, 2.9).length, 2);
  // Deleting a middle entry (triggers bypassed) breaks the chain at the next entry.
  db.exec('DROP TRIGGER ledger_no_delete');
  db.exec('DELETE FROM ledger WHERE seq = 2');
  assert.deepEqual(verify(db), { ok: false, brokenAt: 3 });
});

test('areaM2 is 0 (not NaN) for degenerate rings', () => {
  assert.equal(areaM2([]), 0);
  assert.equal(areaM2([[10, 10]]), 0);
  assert.equal(areaM2([[10, 10], [11, 11]]), 0);
});

test('centroid averages vertices and refuses an empty ring instead of returning NaN', () => {
  assert.deepEqual(centroid([[0, 0], [2, 0], [2, 4], [0, 4]]), [1, 2]);
  assert.throws(() => centroid([]), RangeError);
});

test('ledger list rejects a non-finite afterSeq instead of silently returning nothing', () => {
  const db = openDb();
  tx(db, () => record(db, 'a', 't', { n: 1 }));
  assert.throws(() => list(db, NaN), RangeError);
  assert.throws(() => list(db, Infinity), RangeError);
  assert.equal(list(db, 0).length, 1);
});
