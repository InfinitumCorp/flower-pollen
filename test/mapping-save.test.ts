import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { type DB, all, openDb, run, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { LOG_ODDS_HIT, LOG_ODDS_MISS, OccupancyOctree } from '../src/mapping/occupancy.ts';

let db: DB;
let app: FastifyInstance;
let key = '';
let stationId = '';
let aircraftId = '';

const post = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: { 'x-api-key': key }, payload: payload as object });

before(async () => {
  db = openDb();
  app = buildApp(db, { odin: {} });
  tx(db, () => { key = createApiKey(db, 'test', 'alpha', 'commander').key; });
  stationId = (await post('/v1/stations', { callsign: 'FLOWER-S', kind: 'fixed', lat: 1, lon: 1, bayCount: 2 })).json().id;
  aircraftId = (await post('/v1/aircraft', { serial: 'PLN-S0', stationId, bay: 0 })).json().id;
});
after(() => app.close());

test('loaded leaves are not reported as changed', () => {
  const tree = new OccupancyOctree(1);
  tree.load([{ ix: 9, iy: 9, iz: 9, logOdds: LOG_ODDS_MISS }, { ix: 1, iy: 0, iz: 0, logOdds: LOG_ODDS_HIT }]);
  assert.deepEqual(tree.changedLeaves(), []);
  tree.integrateRay({ x: 0.5, y: 0.5, z: 0.5 }, { x: 2.5, y: 0.5, z: 0.5 }, true);
  assert.deepEqual(tree.changedLeaves().map((v) => v.ix).sort(), [1, 2]);
});

test('ingest writes only the voxels a frame changed', async () => {
  const mapId = (await post('/v1/maps', { name: 'save', stationId, originLat: 1, originLon: 1, resolutionM: 1 })).json().id as string;
  run(db, 'INSERT INTO occupancy_voxels (map_id, ix, iy, iz, log_odds) VALUES (?, 50, 50, 50, -0.4)', mapId);
  run(db, 'CREATE TEMP TABLE voxel_writes (ix INTEGER)');
  for (const op of ['INSERT', 'UPDATE']) {
    run(db, `CREATE TEMP TRIGGER voxel_${op} AFTER ${op} ON occupancy_voxels BEGIN INSERT INTO voxel_writes VALUES (new.ix); END`);
  }
  const frame = async () => {
    run(db, 'DELETE FROM voxel_writes');
    const res = await post(`/v1/maps/${mapId}/lidar`, {
      aircraftId, sensorId: 's', vendor: 'cartesian', pose: { x: 0.5, y: 0.5, z: 0.5, yaw: 0 }, points: [{ x: 3, y: 0, z: 0 }],
    });
    assert.equal(res.statusCode, 200, res.body);
    return all(db, 'SELECT ix FROM voxel_writes ORDER BY ix').map((r) => r.ix as number);
  };

  assert.deepEqual(await frame(), [1, 2, 3]);
  // Evidence still accumulates across frames until both ends of the clamp are reached.
  assert.deepEqual(await frame(), [1, 2, 3]);
  for (let i = 0; i < 4; i++) await frame();
  assert.deepEqual(await frame(), []);
  const stored = all(db, 'SELECT ix, log_odds FROM occupancy_voxels WHERE map_id = ? ORDER BY ix', mapId);
  assert.deepEqual(stored.map((r) => [r.ix, r.log_odds]), [[1, -2], [2, -2], [3, 3.5], [50, -0.4]]);
});
