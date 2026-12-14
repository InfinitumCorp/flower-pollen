import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { loadOrCreateSigner } from '../src/commands.ts';

const area = [[0.001, 0], [0.01, 0], [0.01, 0.009], [0.001, 0.009]];
let app: FastifyInstance;
const keys: Record<string, string> = {};
let stations = 0;

const call = async (who: string, method: 'GET' | 'POST', url: string, payload?: object) => {
  const res = await app.inject({ method, url, payload, headers: { 'x-api-key': keys[who] } });
  assert.ok(res.statusCode < 300, `${method} ${url} -> ${res.statusCode} ${res.body}`);
  return res.body ? res.json() : null;
};

/** A launched mission with two aircraft on their own station. */
async function launched() {
  const n = ++stations;
  const who = `station${n}`;
  const station = (await call('cmd', 'POST', '/v1/stations', { callsign: `S${n}`, kind: 'fixed', lat: 0, lon: 0, bayCount: 2 })).id;
  keys[who] = (await call('cmd', 'POST', '/v1/keys', { name: who, role: 'station', stationId: station })).key;
  await call(who, 'POST', `/v1/stations/${station}/heartbeat`, {});
  const aircraft: string[] = [];
  for (let bay = 0; bay < 2; bay++) {
    const id = (await call('op', 'POST', '/v1/aircraft', { serial: `A-${n}-${bay}`, stationId: station, bay })).id;
    await call(who, 'POST', `/v1/aircraft/${id}/status`, { batteryPct: 100, state: 'ready' });
    aircraft.push(id);
  }
  const mission = (await call('op', 'POST', '/v1/missions', { name: `abort ${n}`, stationId: station, area, minAltM: 10,
    maxAltM: 100, maxDurationS: 600, cellSizeM: 100, requestedAircraft: 2 })).id;
  await call('op', 'POST', `/v1/missions/${mission}/submit`);
  await call('cmd', 'POST', `/v1/missions/${mission}/approve`);
  await call('op', 'POST', `/v1/missions/${mission}/launch`);
  const homeOrders = async () => (await call(who, 'GET', `/v1/stations/${station}/commands`))
    .map((c: any) => c.body).filter((b: any) => ['return', 'recall', 'abort'].includes(b.kind));
  return { mission, aircraft, homeOrders };
}

before(async () => {
  const db = openDb();
  app = buildApp(db, { signer: loadOrCreateSigner(), odin: {} });
  tx(db, () => {
    keys.cmd = createApiKey(db, 'test', 'alpha', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
  });
});
after(() => app.close());

test('an abort after a recall still orders the returning aircraft to stop', async () => {
  const { mission, aircraft, homeOrders } = await launched();
  await call('op', 'POST', `/v1/missions/${mission}/recall`, {});
  await call('op', 'POST', `/v1/missions/${mission}/abort`, { reason: 'return path blocked' });

  const [recall, abort, ...rest] = await homeOrders();
  assert.equal(recall.kind, 'recall');
  assert.equal(abort?.kind, 'abort');
  assert.deepEqual([...abort.aircraftIds].sort(), [...aircraft].sort());
  assert.deepEqual(rest, []);
});

test('aborting an active mission leaves an aircraft already returning on its way home', async () => {
  const { mission, aircraft, homeOrders } = await launched();
  await call('op', 'POST', `/v1/aircraft/${aircraft[0]}/return`, { reason: 'camera fault' });
  await call('op', 'POST', `/v1/missions/${mission}/abort`, { reason: 'weather' });

  const abort = (await homeOrders()).find((b: any) => b.kind === 'abort');
  assert.deepEqual(abort.aircraftIds, [aircraft[1]]);
});

test('a recall does not repeat the order to an aircraft already returning', async () => {
  const { mission, aircraft, homeOrders } = await launched();
  await call('op', 'POST', `/v1/aircraft/${aircraft[0]}/return`, { reason: 'camera fault' });
  await call('op', 'POST', `/v1/missions/${mission}/recall`, {});

  const recall = (await homeOrders()).find((b: any) => b.kind === 'recall');
  assert.deepEqual(recall.aircraftIds, [aircraft[1]]);
});
