import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { loadOrCreateSigner } from '../src/commands.ts';
import { ingestTelemetry, createMission } from '../src/domain/missions.ts';

const area = [[0.001, 0], [0.01, 0], [0.01, 0.009], [0.001, 0.009]];
let app: FastifyInstance;
let testDb: ReturnType<typeof openDb>;
const keys: Record<string, string> = {};
let stations = 0;

const call = async (who: string, method: 'GET' | 'POST', url: string, payload?: object) => {
  const res = await app.inject({ method, url, payload, headers: { 'x-api-key': keys[who] } });
  assert.ok(res.statusCode < 300, `${method} ${url} -> ${res.statusCode} ${res.body}`);
  return res.body ? res.json() : null;
};

/** A launched mission with one aircraft on its own station. */
async function launched() {
  const n = ++stations;
  const who = `station${n}`;
  const station = (await call('cmd', 'POST', '/v1/stations', { callsign: `T${n}`, kind: 'fixed', lat: 0, lon: 0, bayCount: 1 })).id;
  keys[who] = (await call('cmd', 'POST', '/v1/keys', { name: who, role: 'station', stationId: station })).key;
  await call(who, 'POST', `/v1/stations/${station}/heartbeat`, {});
  const id = (await call('op', 'POST', '/v1/aircraft', { serial: `T-${n}`, stationId: station, bay: 0 })).id;
  await call(who, 'POST', `/v1/aircraft/${id}/status`, { batteryPct: 100, state: 'ready' });
  const mission = (await call('op', 'POST', '/v1/missions', { name: `order ${n}`, stationId: station, area, minAltM: 10,
    maxAltM: 100, maxDurationS: 600, cellSizeM: 100, requestedAircraft: 1 })).id;
  await call('op', 'POST', `/v1/missions/${mission}/submit`);
  await call('cmd', 'POST', `/v1/missions/${mission}/approve`);
  await call('op', 'POST', `/v1/missions/${mission}/launch`);
  /** Sends one point; `ago` is how many seconds before now the fix was taken (negative: in the future). */
  const send = (ago: number, lon: number, batteryPct: number) => call(who, 'POST', '/v1/telemetry',
    { points: [{ aircraftId: id, ts: new Date(Date.now() - ago * 1000).toISOString(), lat: 0.004, lon, altM: 50, batteryPct }] });
  const view = () => call('op', 'GET', `/v1/aircraft/${id}`);
  const track = () => call('op', 'GET', `/v1/aircraft/${id}/track`);
  return { send, view, track };
}

before(async () => {
  const db = testDb = openDb();
  app = buildApp(db, { signer: loadOrCreateSigner(), odin: {} });
  tx(db, () => {
    keys.cmd = createApiKey(db, 'test', 'alpha', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
  });
});
after(() => app.close());

test('a replayed older point does not move the current position or battery backwards', async () => {
  const f = await launched();
  await f.send(5, 0.006, 70);
  assert.equal((await f.send(60, 0.002, 95)).accepted, 1);
  const a = await f.view();
  assert.equal(a.lastPosition.lon, 0.006);
  assert.equal(a.batteryPct, 70);
  assert.deepEqual((await f.track()).map((p: any) => p.lon), [0.002, 0.006], 'history is kept, oldest first');
});

test('a station clock running ahead does not freeze the position once corrected', async () => {
  const f = await launched();
  await f.send(-3600, 0.002, 90);
  await new Promise((r) => setTimeout(r, 10));
  await f.send(0, 0.006, 80);
  const a = await f.view();
  assert.equal(a.lastPosition.lon, 0.006);
  assert.equal(a.batteryPct, 80);
});

test('an old point with a low battery still sends the aircraft home', async () => {
  const f = await launched();
  await f.send(5, 0.006, 40);
  await f.send(60, 0.002, 10);
  assert.equal((await f.view()).state, 'returning');
});

test('a point with an unparseable timestamp is rejected without rolling back the rest of the batch', async () => {
  const f = await launched();
  const id = (await f.view()).id;
  const good = { aircraftId: id, lat: 0.004, lon: 0.006, altM: 50, batteryPct: 80 };
  const res = ingestTelemetry(testDb, { role: 'commander', name: 'test' } as any,
    [{ ...good, ts: 'not a date' }, { ...good, lat: Number.NaN }, good]);
  assert.equal(res.accepted, 1);
  assert.deepEqual(res.rejected.map((r) => r.reason), ['invalid telemetry values', 'invalid telemetry values']);
  assert.equal((await f.track()).length, 1);
});

test('a point with out-of-range coordinates or battery is rejected at the domain layer', async () => {
  const f = await launched();
  const id = (await f.view()).id;
  const good = { aircraftId: id, lat: 0.004, lon: 0.006, altM: 50, batteryPct: 80 };
  const res = ingestTelemetry(testDb, { role: 'commander', name: 'test' } as any,
    [{ ...good, lat: 91 }, { ...good, lon: -181 }, { ...good, batteryPct: 101 }, { ...good, batteryPct: -1 }, good]);
  assert.equal(res.accepted, 1);
  assert.equal(res.rejected.length, 4);
});

test('a point with an out-of-range altitude is rejected at the domain layer', async () => {
  const f = await launched();
  const id = (await f.view()).id;
  const good = { aircraftId: id, lat: 0.004, lon: 0.006, altM: 50, batteryPct: 80 };
  const res = ingestTelemetry(testDb, { role: 'commander', name: 'test' } as any,
    [{ ...good, altM: 10_001 }, { ...good, altM: -101 }, good]);
  assert.equal(res.accepted, 1);
  assert.equal(res.rejected.length, 2);
});

test('a point with a non-string aircraftId is rejected without rolling back the rest of the batch', async () => {
  const f = await launched();
  const id = (await f.view()).id;
  const good = { aircraftId: id, lat: 0.004, lon: 0.006, altM: 50, batteryPct: 80 };
  const res = ingestTelemetry(testDb, { role: 'commander', name: 'test' } as any,
    [{ ...good, aircraftId: undefined as any }, { ...good, aircraftId: { x: 1 } as any }, good]);
  assert.equal(res.accepted, 1);
  assert.deepEqual(res.rejected.map((r) => r.reason), ['unknown aircraft', 'unknown aircraft']);
});

test('createMission rejects out-of-range or non-finite limits for non-HTTP callers', async () => {
  const f = await launched();
  const stationId = (await call('op', 'GET', `/v1/aircraft/${(await f.view()).id}`)).stationId;
  const base = { name: 'direct', stationId, area: area as any, noGo: [], minAltM: 10, maxAltM: 100, maxDurationS: 600, cellSizeM: 100, requestedAircraft: 1 };
  const p = { role: 'operator', name: 'test' } as any;
  for (const bad of [{ name: '' }, { minAltM: NaN }, { maxAltM: Infinity }, { maxAltM: 501 }, { maxDurationS: 10.5 },
    { cellSizeM: 0 }, { requestedAircraft: 0 }]) {
    assert.throws(() => createMission(testDb, p, { ...base, ...bad }), (e: any) => e.status === 400, JSON.stringify(bad));
  }
});
