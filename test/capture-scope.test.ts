import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';

let app: FastifyInstance;
const keys: Record<string, string> = {};
const ids: Record<string, string> = {};

const call = async (who: string, method: 'GET' | 'POST', url: string, payload?: object) => {
  const res = await app.inject({ method, url, payload, headers: { 'x-api-key': keys[who] } });
  return { status: res.statusCode, body: res.body ? res.json() : null };
};
const ok = async (who: string, url: string, payload?: object) => {
  const r = await call(who, 'POST', url, payload);
  assert.ok(r.status < 300, `POST ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const capture = (who: string, aircraftId: string, stationId: string, missionId?: string) =>
  call(who, 'POST', '/v1/captures', {
    aircraftId, stationId, missionId, uri: 'https://cumulus.example/blob/abc', sha256: 'a'.repeat(64), bytes: 1,
  });

before(async () => {
  const db = openDb();
  app = buildApp(db, { odin: {} });
  tx(db, () => {
    keys.cmd = createApiKey(db, 'test', 'alpha', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
  });
  for (const [n, callsign] of [['1', 'FLOWER-1'], ['2', 'FLOWER-2']]) {
    const st = await ok('cmd', '/v1/stations', { callsign, kind: 'fixed', lat: 0, lon: 0, bayCount: 4 });
    ids[`st${n}`] = st.id;
    keys[`st${n}`] = (await ok('cmd', '/v1/keys', { name: callsign, role: 'station', stationId: st.id })).key;
    const a = await ok('op', '/v1/aircraft', { serial: `PLN-${n}`, stationId: st.id, bay: 0 });
    ids[`a${n}`] = a.id;
    await ok(`st${n}`, `/v1/stations/${st.id}/heartbeat`, { status: 'online' });
    await ok(`st${n}`, `/v1/aircraft/${a.id}/status`, { batteryPct: 100, state: 'ready' });
    const m = await ok('op', '/v1/missions', {
      name: `survey ${n}`, stationId: st.id, area: [[0.001, 0], [0.004, 0], [0.004, 0.003], [0.001, 0.003]],
      minAltM: 30, maxAltM: 120, maxDurationS: 600, requestedAircraft: 1,
    });
    ids[`m${n}`] = m.id;
    await ok('op', `/v1/missions/${m.id}/submit`);
    await ok('cmd', `/v1/missions/${m.id}/approve`);
    await ok('op', `/v1/missions/${m.id}/launch`);
    await ok(`st${n}`, `/v1/aircraft/${a.id}/dock`, { stationId: st.id, bay: 0, batteryPct: 60 });
  }
});
after(() => app.close());

test('a station cannot file a capture for another station\'s aircraft', async () => {
  assert.equal((await capture('st1', ids.a2, ids.st1)).status, 403);
  assert.equal((await capture('st1', ids.a2, ids.st1, ids.m2)).status, 403);
  assert.equal((await capture('st1', ids.a2, ids.st2, ids.m2)).status, 403);
});

test('a capture can only name a mission the aircraft was launched on', async () => {
  assert.equal((await capture('st1', ids.a1, ids.st1, '00000000-0000-4000-8000-000000000000')).status, 404);
  assert.equal((await capture('st1', ids.a1, ids.st1, ids.m2)).status, 409);
  assert.equal((await call('op', 'GET', '/v1/captures')).body.length, 0, 'rejected captures are not stored');
});

test('own aircraft: captures are accepted with or without its mission', async () => {
  assert.equal((await capture('st1', ids.a1, ids.st1, ids.m1)).status, 201);
  assert.equal((await capture('st1', ids.a1, ids.st1)).status, 201);
});
