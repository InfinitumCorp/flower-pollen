import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { type DB, openDb, run, tx } from '../src/db.ts';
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
async function loaded(url: string) {
  const original = OccupancyOctree.prototype.load;
  const sizes: number[] = [];
  OccupancyOctree.prototype.load = function (this: OccupancyOctree, voxels: Voxel[]) {
    sizes.push(voxels.length);
    original.call(this, voxels);
  };
  try {
    const res = await get(url);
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
