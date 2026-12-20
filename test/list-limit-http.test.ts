import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { loadOrCreateSigner } from '../src/commands.ts';

let app: FastifyInstance;
let key = '';
const ST = '11111111-1111-4111-8111-111111111111';
const AC = '22222222-2222-4222-8222-222222222222';
const MAP = '33333333-3333-4333-8333-333333333333';

before(() => {
  const db = openDb();
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare("INSERT INTO stations (id, callsign, kind, lat, lon, bay_count, created_at) VALUES (?, 'st', 'fixed', 0, 0, 1, 't')").run(ST);
  db.prepare("INSERT INTO aircraft (id, serial, state, created_at) VALUES (?, 's1', 'docked', 't')").run(AC);
  db.prepare("INSERT INTO occupancy_maps (id, name, origin_lat, origin_lon, origin_alt_m, resolution_m, created_at) VALUES (?, 'm', 0, 0, 0, 1, 't')").run(MAP);
  app = buildApp(db, { signer: loadOrCreateSigner(), odin: {} });
  tx(db, () => { key = createApiKey(db, 'test', 'alpha', 'commander').key; });
});
after(() => app.close());

const get = (url: string) => app.inject({ method: 'GET', url, headers: { 'x-api-key': key } });

test('ledger list rejects non-positive, oversized and non-numeric limits', async () => {
  for (const limit of ['-1', '0', '1001', 'abc', '1.5']) {
    const res = await get(`/v1/ledger?limit=${limit}`);
    assert.ok(res.statusCode >= 400 && res.statusCode < 500, `limit=${limit} -> ${res.statusCode}`);
  }
  assert.equal((await get('/v1/ledger?limit=1')).statusCode, 200);
});

test('track, commands and voxels lists reject out-of-range limits over HTTP', async () => {
  const urls = [`/v1/aircraft/${AC}/track`, `/v1/stations/${ST}/commands`, `/v1/maps/${MAP}/voxels`];
  for (const base of urls) {
    for (const limit of ['-1', '0', '1000000', 'abc', '1.5']) {
      const res = await get(`${base}?limit=${limit}`);
      assert.ok(res.statusCode >= 400 && res.statusCode < 500, `${base}?limit=${limit} -> ${res.statusCode}`);
    }
    assert.equal((await get(`${base}?limit=1`)).statusCode, 200, base);
  }
});
