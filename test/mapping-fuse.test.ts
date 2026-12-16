import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { type DB, all, openDb, run, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';

let db: DB;
let app: FastifyInstance;
let key = '';

const headers = () => ({ 'x-api-key': key });
const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: headers(), payload });

before(async () => {
  db = openDb();
  app = buildApp(db, { odin: {} });
  tx(db, () => { key = createApiKey(db, 'test', 'alpha', 'commander').key; });
});
after(() => app.close());

async function newMap(resolutionM: number, voxels: number[][] = []) {
  const id = (await post('/v1/maps', { name: `r${resolutionM}`, originLat: 1, originLon: 1, resolutionM })).json().id as string;
  for (const v of voxels) run(db, 'INSERT INTO occupancy_voxels (map_id, ix, iy, iz, log_odds) VALUES (?,?,?,?,?)', id, ...[...v]);
  return id;
}

const stored = (id: string) =>
  all(db, 'SELECT ix, iy, iz, log_odds FROM occupancy_voxels WHERE map_id = ? ORDER BY ix, iy, iz', id)
    .map((r) => [r.ix, r.iy, r.iz, r.log_odds]);

test('fusing a coarser map keeps the whole volume of each obstacle', async () => {
  // One 2 m voxel spanning x 2..4, y -2..0, z 0..2.
  const source = await newMap(2, [[1, -1, 0, 2]]);
  const dest = await newMap(0.5, [[4, -4, 0, -0.4]]);
  const res = await post(`/v1/maps/${dest}/fuse`, { sourceMapId: source });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().occupied, 64);

  const cells = stored(dest);
  assert.equal(cells.length, 64);
  for (const [ix, iy, iz, logOdds] of cells as number[][]) {
    assert.ok(ix >= 4 && ix <= 7 && iy >= -4 && iy <= -1 && iz >= 0 && iz <= 3, `${ix},${iy},${iz}`);
    assert.equal(logOdds, 2);
  }
  // A point near the edge of the source voxel, well away from its centre.
  const near = await app.inject({ method: 'GET', url: `/v1/maps/${dest}/query?x=2.1&y=-0.1&z=1.9`, headers: headers() });
  assert.equal(near.json().occupancy, 'occupied');
});

test('a fuse that would expand into too many cells is refused and writes nothing', async () => {
  // A 5 m voxel is a million 5 cm cells.
  const source = await newMap(5, [[0, 0, 0, 2]]);
  const dest = await newMap(0.05);
  const res = await post(`/v1/maps/${dest}/fuse`, { sourceMapId: source });
  assert.equal(res.statusCode, 400, res.body);
  assert.deepEqual(stored(dest), []);
});
