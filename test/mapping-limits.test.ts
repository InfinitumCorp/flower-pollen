import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { sphericalToCartesian } from '../src/mapping/lidar.ts';
import { OccupancyOctree } from '../src/mapping/occupancy.ts';

let app: FastifyInstance;
let key = '';
let mapId = '';
let aircraftId = '';

// Raw JSON text: JSON.stringify would turn Infinity into null, but 1e999 on the wire parses to Infinity.
const post = (url: string, payload: string) =>
  app.inject({ method: 'POST', url, headers: { 'x-api-key': key, 'content-type': 'application/json' }, payload });
const get = (url: string) => app.inject({ method: 'GET', url, headers: { 'x-api-key': key } });
const POSE = '"pose":{"x":0,"y":0,"z":0,"yaw":0}';

before(async () => {
  const db = openDb();
  app = buildApp(db, { odin: {} });
  tx(db, () => { key = createApiKey(db, 'test', 'alpha', 'commander').key; });
  const station = (await post('/v1/stations', '{"callsign":"FLOWER-N","kind":"fixed","lat":1,"lon":1,"bayCount":2}')).json();
  aircraftId = (await post('/v1/aircraft', JSON.stringify({ serial: 'PLN-N0', stationId: station.id, bay: 0 }))).json().id;
  mapId = (await post('/v1/maps', JSON.stringify({ name: 'bounds', stationId: station.id, originLat: 1, originLon: 1 }))).json().id;
});
after(() => app.close());

test('non-finite lidar numbers are rejected and nothing is mapped', async () => {
  const frames = [
    '"vendor":"ouster","returns":[{"azimuthRad":1e999,"elevationRad":0,"rangeM":5}]',
    '"vendor":"velodyne","returns":[{"azimuthRad":0,"elevationRad":-1e999,"rangeM":5}]',
    '"vendor":"livox","points":[{"x":1e999,"y":0,"z":0}]',
  ];
  for (const frame of frames) {
    const res = await post(`/v1/maps/${mapId}/lidar`, `{"aircraftId":"${aircraftId}","sensorId":"s",${frame},${POSE}}`);
    assert.equal(res.statusCode, 400, res.body);
  }
  assert.equal((await get(`/v1/maps/${mapId}`)).json().occupied, 0);
});

test('non-finite sonar beam angles are rejected', async () => {
  const res = await post(`/v1/maps/${mapId}/sonar`,
    `{"aircraftId":"${aircraftId}","arrayId":"a",${POSE},"beams":[{"id":"b","azimuthRad":1e999,"elevationRad":0}],"returns":[{"beamId":"b","rangeM":2}]}`);
  assert.equal(res.statusCode, 400, res.body);
});

test('non-finite query coordinates are rejected', async () => {
  assert.equal((await get(`/v1/maps/${mapId}/query?x=Infinity&y=0&z=0`)).statusCode, 400);
  assert.equal((await get(`/v1/maps/${mapId}/landing-site?x=1e999`)).statusCode, 400);
});

test('decoder and octree drop non-finite values on their own', () => {
  assert.equal(sphericalToCartesian({ azimuthRad: Infinity, elevationRad: 0, rangeM: 5 }), null);
  const tree = new OccupancyOctree(0.5);
  const origin = { x: 0, y: 0, z: 0 };
  assert.deepEqual(tree.integrateRay(origin, { x: Number.NaN, y: 0, z: 0 }, true), { updated: 0 });
  assert.deepEqual(tree.integrateRay(origin, { x: Infinity, y: 0, z: 0 }, true), { updated: 0 });
  assert.equal(tree.leaves().length, 0);
});
