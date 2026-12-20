import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyPose, cornerCloud } from '../src/mapping/sim.ts';
import { decodeLidar } from '../src/mapping/lidar.ts';
import { OccupancyOctree, occupancyOf } from '../src/mapping/occupancy.ts';
import { curvature, icp, applyRigid, splitFeatures } from '../src/mapping/icp.ts';
import { filterRange } from '../src/mapping/sonar.ts';
import { advise, DEFAULT_THRESHOLDS } from '../src/mapping/avoidance.ts';
import { toPcd, toPly } from '../src/mapping/export.ts';
import { buildFeeds, clusterOccupied } from '../src/mapping/feeds.ts';
import { enuToLlh, v3 } from '../src/mapping/geom.ts';

test('velodyne and ouster spherical frames share one cartesian sensor frame', () => {
  const velodyne = decodeLidar({
    vendor: 'velodyne', sensorId: 'vlp',
    returns: [{ azimuthRad: 0, elevationRad: 0, rangeM: 2, intensity: 4 }],
  });
  const ouster = decodeLidar({
    vendor: 'ouster', sensorId: 'os',
    returns: [{ azimuthRad: 0, elevationRad: 0, rangeMm: 2000 }],
  });
  assert.equal(velodyne.length, 1);
  assert.ok(Math.abs(velodyne[0].x - 2) < 1e-9);
  assert.ok(Math.abs(velodyne[0].y) < 1e-9 && Math.abs(velodyne[0].z) < 1e-9);
  assert.equal(velodyne[0].intensity, 4);
  assert.ok(Math.abs(ouster[0].x - velodyne[0].x) < 1e-9);
  const livox = decodeLidar({ vendor: 'livox', sensorId: 'mid360', points: [{ x: 1, y: 2, z: 3 }] });
  assert.deepEqual(livox[0], { x: 1, y: 2, z: 3 });
  assert.equal(decodeLidar({ vendor: 'velodyne', sensorId: 'vlp', returns: [{ azimuthRad: 0, elevationRad: 0, rangeM: 0 }] }).length, 0);
});

test('octree ray marks the endpoint occupied, the path free, and leaves the rest unknown', () => {
  const tree = new OccupancyOctree(1);
  tree.integrateRay(v3(0.1, 0.1, 0.1), v3(5.1, 0.1, 0.1), true);
  assert.equal(tree.stateAt(v3(5.2, 0.2, 0.2)).occupancy, 'occupied');
  assert.equal(tree.stateAt(v3(2.5, 0.2, 0.2)).occupancy, 'free');
  assert.equal(tree.stateAt(v3(2.5, 3, 0.2)).occupancy, 'unknown');
  assert.equal(occupancyOf(undefined), 'unknown');
  const [ix] = tree.indexAt(v3(5.2, 0.2, 0.2));
  assert.equal(tree.stateAtLevel(Math.floor(ix / 2), 0, 0, 1), 'occupied');
  const again = new OccupancyOctree(1);
  again.load(tree.leaves());
  assert.equal(again.stateAt(v3(5.2, 0.2, 0.2)).occupancy, 'occupied');
});

test('LOAM-style curvature splits a flat run from a corner, and ICP recovers a rigid motion', () => {
  const line = [v3(0, 0, 0), v3(1, 0, 0), v3(2, 0, 0)].map((p) => ({ ...p }));
  assert.ok(curvature(line, 1) < 1e-9);
  const bent = [v3(0, 0, 0), v3(1, 1, 0), v3(2, 0, 0)].map((p) => ({ ...p }));
  assert.ok(curvature(bent, 1) > 1);
  const grid = [];
  for (let x = 0; x <= 2; x += 0.5) for (let y = 0; y <= 2; y += 0.5) grid.push({ x, y, z: 0 });
  grid.push({ x: 1, y: 1, z: 1 });
  const { planes, edges } = splitFeatures(grid, 0.3);
  assert.ok(planes.length > 8);
  assert.ok(edges.length >= 1);
  const cloud = cornerCloud(1, 0.5);
  // Frame-to-frame motion stays inside one voxel of the sweep, which is the ICP basin.
  const moved = applyPose(cloud, { x: 0.05, y: -0.04, z: 0.02, yaw: 0.03, pitch: 0, roll: 0 });
  const fit = icp(moved, cloud, { maxDist: 0.4, minPairs: 8 });
  assert.ok(fit.pairs >= 8, `pairs ${fit.pairs}`);
  let err = 0;
  for (const p of moved) {
    const q = applyRigid(fit.rigid, p);
    let nearest = Infinity;
    for (const t of cloud) nearest = Math.min(nearest, Math.hypot(q.x - t.x, q.y - t.y, q.z - t.z));
    err += nearest;
  }
  assert.ok(err / moved.length < 0.08, `mean snap ${err / moved.length} fitness ${fit.fitness} iter ${fit.iterations}`);
});

test('sonar median keeps a noisy range and rejects a jump', () => {
  const beam = { minRangeM: 0.15, maxRangeM: 12 };
  const first = filterRange(beam, 1, { history: [], window: 5, jumpM: 1.5 });
  assert.equal(first.accepted, true);
  assert.equal(first.rangeM, 1);
  const noisy = filterRange(beam, 1.2, { history: first.history, window: 5, jumpM: 1.5 });
  assert.equal(noisy.rangeM, 1.1);
  const jump = filterRange(beam, 6, { history: noisy.history, window: 5, jumpM: 1.5 });
  assert.equal(jump.accepted, false);
  assert.equal(jump.reason, 'range jump');
  assert.equal(filterRange(beam, 0.01, { history: [], window: 5, jumpM: 1.5 }).reason, 'outside range gate');
});

test('sonar window below 1 or non-finite keeps only the newest sample', () => {
  const beam = { minRangeM: 0.15, maxRangeM: 12 };
  for (const window of [0, -2, Number.NaN]) {
    const r = filterRange(beam, 1.2, { history: [1, 1.1, 1.0], window, jumpM: 1.5 });
    assert.deepEqual(r.history, [1.2]);
  }
});

test('landing and close-quarters hooks are advisories', () => {
  const far = advise([{ id: 'fwd', azimuthRad: 0, elevationRad: 0, rangeM: 6 }]);
  assert.equal(far.landing, 'clear');
  assert.equal(far.closeQuarters, 'clear');
  assert.equal(far.advisoryOnly, true);
  const low = advise([
    { id: 'down', azimuthRad: 0, elevationRad: -1.2, rangeM: 0.4 },
    { id: 'fwd', azimuthRad: 0, elevationRad: 0, rangeM: 2 },
  ]);
  assert.equal(low.landing, 'abort');
  assert.equal(low.closeQuarters, 'stop');
  assert.equal(low.nearestM, 0.4);
});

test('PCD and PLY list the occupied centres, and ODIN/ARGUS feeds stay non-engaging', () => {
  const pcd = toPcd([{ x: 1, y: 2, z: 3, intensity: 0.5 }]);
  assert.match(pcd, /^# \.PCD v0\.7/);
  assert.match(pcd, /DATA ascii\n1\.0000 2\.0000 3\.0000 0\.5000/);
  const ply = toPly([{ x: 1, y: 2, z: 3, intensity: 0.5 }]);
  assert.match(ply, /element vertex 1/);
  assert.match(ply, /end_header/);
  const origin = { lat: 38.9, lon: -77.2, altM: 10 };
  const bundle = buildFeeds({
    mapId: 'map-1', origin, resolutionM: 0.5,
    clusters: clusterOccupied([{ ix: 1, iy: 0, iz: 0, logOdds: 0.85, center: v3(5, 0, 0) }], 2),
    ownship: [{ callsign: 'PLN-1', position: v3(0, 0, 0) }],
    sources: ['lidar:livox:a'],
    time: '2026-12-12T00:00:00.000Z',
  });
  assert.deepEqual(bundle.reports.map((r) => r.kind).sort(), ['contact', 'position']);
  const contact = bundle.reports.find((r) => r.kind === 'contact')!;
  assert.equal(contact.affiliation, 'neutral');
  assert.equal(contact.confidence, 0.85);
  assert.equal(contact.source, 'json:flower-pollen');
  assert.ok(!bundle.reports.some((r) => !['position', 'contact'].includes(r.kind)));
  assert.equal(bundle.argusObservations[0].is_potential_threat, false);
  assert.equal(bundle.argusObservations[0].spectrum_anomaly, false);
  assert.equal(bundle.argusObservations[0].raw_class, 'unknown');
  assert.equal(bundle.mapLayer.schema, 'infinitum.pollen.map-layer.v1');
  const llh = enuToLlh(origin, v3(0, 0, 0));
  assert.equal(llh.lat, origin.lat);
  assert.equal(llh.lon, origin.lon);
});

test('clusterOccupied clamps a negative or non-finite limit to zero clusters', () => {
  const vs = [0, 10, 20].map((x, i) => ({ ix: i, iy: 0, iz: 0, logOdds: 1, center: v3(x, 0, 0) }));
  assert.equal(clusterOccupied(vs, 2, 2).length, 2);
  assert.equal(clusterOccupied(vs, 2, -1).length, 0);
  assert.equal(clusterOccupied(vs, 2, Number.NaN).length, 0);
});

test('clusterOccupied rejects a non-positive or non-finite cell size', () => {
  const vs = [0, 10].map((x, i) => ({ ix: i, iy: 0, iz: 0, logOdds: 1, center: v3(x, 0, 0) }));
  for (const cell of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => clusterOccupied(vs, cell), RangeError);
  }
});

test('advise rejects non-finite thresholds and treats NaN elevation as a landing beam', () => {
  assert.throws(() => advise([], { ...DEFAULT_THRESHOLDS, stopM: Number.NaN }), RangeError);
  const r = advise([{ id: 'x', azimuthRad: 0, elevationRad: Number.NaN, rangeM: 1 }]);
  assert.equal(r.landing, 'abort');
});
