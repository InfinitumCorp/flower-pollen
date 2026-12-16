import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { type DB, all, openDb, run, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { OccupancyOctree, type Voxel } from '../src/mapping/occupancy.ts';

let db: DB;
let app: FastifyInstance;
let key = '';
let mapId = '';

const headers = () => ({ 'x-api-key': key });
const get = (url: string) => app.inject({ method: 'GET', url: `/v1/maps/${mapId}${url}`, headers: headers() });

/** Sizes of the voxel batches a request reads from the database into an octree. */
const loaded = (url: string) => batches(() => get(url));

async function batches(request: () => ReturnType<typeof get>) {
  const original = OccupancyOctree.prototype.load;
  const sizes: number[] = [];
  OccupancyOctree.prototype.load = function (this: OccupancyOctree, voxels: Voxel[]) {
    sizes.push(voxels.length);
    original.call(this, voxels);
  };
  try {
    const res = await request();
    assert.equal(res.statusCode, 200, res.body);
    return { res, sizes };
  } finally {
    OccupancyOctree.prototype.load = original;
  }
}

before(async () => {
  db = openDb();
  app = buildApp(db, { odin: {} });
  tx(db, () => { key = createApiKey(db, 'test', 'alpha', 'commander').key; });
  mapId = (await app.inject({
    method: 'POST', url: '/v1/maps', headers: headers(), payload: { name: 'load', originLat: 1, originLon: 1, resolutionM: 1 },
  })).json().id;
  // A block at negative indices (x, y = -2..-1), one far obstacle and a row of free space.
  const voxels = [[-2, -2, 0, -0.4], [-1, -1, 1, 2], [20, 0, 0, 3.5], [0, 0, 0, -0.4], [1, 0, 0, -0.4], [2, 0, 0, -0.4]];
  for (const v of voxels) run(db, 'INSERT INTO occupancy_voxels (map_id, ix, iy, iz, log_odds) VALUES (?,?,?,?,?)', mapId, ...v);
});
after(() => app.close());

test('a point query reads only its level 1 block', async () => {
  const { res, sizes } = await loaded('/query?x=-1.5&y=-1.5&z=0.5');
  assert.deepEqual(sizes, [2]);
  const body = res.json();
  assert.equal(body.occupancy, 'free');
  assert.deepEqual(body.index, { ix: -2, iy: -2, iz: 0 });
  // The occupied sibling still shows through the coarse cell.
  assert.equal(body.level1, 'occupied');

  const empty = (await loaded('/query?x=100&y=100&z=100')).res.json();
  assert.equal(empty.occupancy, 'unknown');
  assert.equal(empty.probability, null);
  assert.equal(empty.level1, 'unknown');
});

test('export, feeds and landing site read only occupied voxels', async () => {
  const exported = await loaded('/export?format=ply');
  assert.deepEqual(exported.sizes, [2]);
  assert.match(exported.res.body, /element vertex 2\n/);
  assert.deepEqual((await loaded('/feeds')).sizes, [2]);
  assert.deepEqual((await loaded('/landing-site')).sizes, [2]);
});

const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: headers(), payload });

async function newMap(name: string, stationId: string) {
  return (await post('/v1/maps', { name, stationId, originLat: 1, originLon: 1, resolutionM: 1 })).json().id as string;
}

const seed = (id: string, voxels: number[][]) => {
  for (const v of voxels) run(db, 'INSERT INTO occupancy_voxels (map_id, ix, iy, iz, log_odds) VALUES (?,?,?,?,?)', id, ...v);
};

const stored = (id: string) =>
  all(db, 'SELECT ix, iy, iz, log_odds FROM occupancy_voxels WHERE map_id = ? ORDER BY ix, iy, iz', id)
    .map((r) => [r.ix, r.iy, r.iz, r.log_odds]);

test('lidar, sonar and fuse read only the box their cells fall in', async () => {
  const stationId = (await post('/v1/stations', { callsign: 'FLOWER-B', kind: 'fixed', lat: 1, lon: 1, bayCount: 2 })).json().id;
  const aircraftId = (await post('/v1/aircraft', { serial: 'PLN-B0', stationId, bay: 0 })).json().id;
  const pose = { x: 0.5, y: 0.5, z: 0.5, yaw: 0 };
  // One voxel on the ray, one occupied voxel far outside it.
  const before = [[2, 0, 0, -0.4], [40, 40, 0, 2]];

  const lidarMap = await newMap('lidar box', stationId);
  seed(lidarMap, before);
  const lidar = await batches(() => post(`/v1/maps/${lidarMap}/lidar`, {
    aircraftId, sensorId: 's', vendor: 'cartesian', pose, points: [{ x: 3, y: 0, z: 0 }],
  }));
  assert.deepEqual(lidar.sizes, [1]);
  assert.equal(lidar.res.json().occupied, 2);
  assert.deepEqual(stored(lidarMap), [[1, 0, 0, -0.4], [2, 0, 0, -0.8], [3, 0, 0, 2], [40, 40, 0, 2]]);

  const sonarMap = await newMap('sonar box', stationId);
  seed(sonarMap, before);
  const sonar = await batches(() => post(`/v1/maps/${sonarMap}/sonar`, {
    aircraftId, arrayId: 'us', pose,
    beams: [{ id: 'fwd', azimuthRad: 0, elevationRad: 0, maxRangeM: 8 }],
    returns: [{ beamId: 'fwd', rangeM: 3 }],
  }));
  assert.deepEqual(sonar.sizes, [1]);
  assert.equal(sonar.res.json().occupied, 2);
  assert.deepEqual(stored(sonarMap), stored(lidarMap));

  const dest = await newMap('fuse box', stationId);
  seed(dest, [[3, 0, 0, -0.4], [-30, 0, 0, 2]]);
  const fused = await batches(() => post(`/v1/maps/${dest}/fuse`, { sourceMapId: lidarMap }));
  // Source: its two occupied voxels. Destination: the one voxel between them.
  assert.deepEqual(fused.sizes, [2, 1]);
  assert.equal(fused.res.json().occupied, 3);
  assert.deepEqual(stored(dest), [[-30, 0, 0, 2], [3, 0, 0, 2], [40, 40, 0, 2]]);
});
