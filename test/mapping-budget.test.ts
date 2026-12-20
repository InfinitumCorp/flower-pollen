import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { type DB, openDb, run, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { MAX_MAP_VOXELS } from '../src/domain/maps.ts';
import { rayCells, traverseVoxels } from '../src/mapping/occupancy.ts';

let db: DB;
let app: FastifyInstance;
let key = '';
let stationId = '';
let aircraftId = '';

const post = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: { 'x-api-key': key }, payload: payload as object });
const get = (url: string) => app.inject({ method: 'GET', url, headers: { 'x-api-key': key } });
const POSE = { x: 0, y: 0, z: 0, yaw: 0 };

const newMap = async (resolutionM: number) =>
  (await post('/v1/maps', { name: `r${resolutionM}`, stationId, originLat: 1, originLon: 1, resolutionM })).json().id as string;
const lidar = (mapId: string, points: object[]) =>
  post(`/v1/maps/${mapId}/lidar`, { aircraftId, sensorId: 's', vendor: 'cartesian', pose: POSE, points });

before(async () => {
  db = openDb();
  app = buildApp(db, { odin: {} });
  tx(db, () => { key = createApiKey(db, 'test', 'alpha', 'commander').key; });
  stationId = (await post('/v1/stations', { callsign: 'FLOWER-B', kind: 'fixed', lat: 1, lon: 1, bayCount: 2 })).json().id;
  aircraftId = (await post('/v1/aircraft', { serial: 'PLN-B0', stationId, bay: 0 })).json().id;
});
after(() => app.close());

test('rayCells matches the length of the walk', () => {
  const a = { x: 0.13, y: -0.4, z: 1.02 };
  for (const b of [{ x: 7.3, y: 2.2, z: -3.1 }, { x: -5, y: -0.4, z: 1.02 }, a]) {
    assert.equal(rayCells(a, b, 0.25), traverseVoxels(a, b, 0.25).length);
  }
});

test('traverseVoxels and rayCells reject bad resolution and non-finite endpoints', () => {
  const o = { x: 0, y: 0, z: 0 };
  const p = { x: 1, y: 1, z: 1 };
  for (const res of [0, -1, NaN, Infinity]) {
    assert.throws(() => traverseVoxels(o, p, res), RangeError);
    assert.throws(() => rayCells(o, p, res), RangeError);
  }
  assert.throws(() => traverseVoxels(o, { x: NaN, y: 0, z: 0 }, 0.25), RangeError);
  assert.throws(() => rayCells(o, { x: 0, y: Infinity, z: 0 }, 0.25), RangeError);
});

test('a frame that would cross too many voxels is refused and nothing is mapped', async () => {
  const mapId = await newMap(0.05);
  const long = Array.from({ length: 1000 }, (_, i) => ({ x: 75, y: i * 0.01, z: 0 }));
  const res = await lidar(mapId, long);
  assert.equal(res.statusCode, 400, res.body);
  assert.equal((await get(`/v1/maps/${mapId}`)).json().occupied, 0);
  // A short frame on the same fine map is still accepted.
  const ok = await lidar(mapId, [{ x: 5, y: 0, z: 0 }]);
  assert.equal(ok.statusCode, 200, ok.body);
});

test('a full map refuses LiDAR frames but still takes sonar', async () => {
  const mapId = await newMap(0.5);
  run(db, `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?2)
           INSERT INTO occupancy_voxels (map_id, ix, iy, iz, log_odds) SELECT ?1, i, 1000, 0, -0.4 FROM n`,
    mapId, MAX_MAP_VOXELS);
  const res = await lidar(mapId, [{ x: 5, y: 0, z: 0 }]);
  assert.equal(res.statusCode, 409, res.body);
  const sonar = await post(`/v1/maps/${mapId}/sonar`, {
    aircraftId, arrayId: 'a', pose: POSE,
    beams: [{ id: 'b', azimuthRad: 0, elevationRad: 0 }], returns: [{ beamId: 'b', rangeM: 1 }],
  });
  assert.equal(sonar.statusCode, 200, sonar.body);
});
