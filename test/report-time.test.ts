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

const call = async (who: string, method: 'GET' | 'POST', url: string, payload?: object) => {
  const res = await app.inject({ method, url, payload, headers: { 'x-api-key': keys[who] } });
  assert.ok(res.statusCode < 300, `${method} ${url} -> ${res.statusCode} ${res.body}`);
  return res.body ? res.json() : null;
};

before(async () => {
  const db = openDb();
  app = buildApp(db, { signer: loadOrCreateSigner(), odin: {} });
  tx(db, () => {
    keys.cmd = createApiKey(db, 'test', 'alpha', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
  });
});
after(() => app.close());

test('an ODIN position report carries the time of the fix, not of the last contact', async () => {
  const station = (await call('cmd', 'POST', '/v1/stations', { callsign: 'R1', kind: 'fixed', lat: 0, lon: 0, bayCount: 1 })).id;
  keys.st = (await call('cmd', 'POST', '/v1/keys', { name: 'st', role: 'station', stationId: station })).key;
  await call('st', 'POST', `/v1/stations/${station}/heartbeat`, {});
  const id = (await call('op', 'POST', '/v1/aircraft', { serial: 'R-1', stationId: station, bay: 0 })).id;
  const ready = () => call('st', 'POST', `/v1/aircraft/${id}/status`, { batteryPct: 100, state: 'ready' });
  const launch = async (name: string) => {
    const mission = (await call('op', 'POST', '/v1/missions', { name, stationId: station, area, minAltM: 10,
      maxAltM: 100, maxDurationS: 600, cellSizeM: 100, requestedAircraft: 1 })).id;
    await call('op', 'POST', `/v1/missions/${mission}/submit`);
    await call('cmd', 'POST', `/v1/missions/${mission}/approve`);
    await call('op', 'POST', `/v1/missions/${mission}/launch`);
  };
  const reportTime = async () => (await call('op', 'GET', '/v1/reports/odin')).reports
    .find((r: any) => r.callsign === 'R-1').time;

  await ready();
  await launch('first');
  const fix = new Date(Date.now() - 120_000).toISOString();
  await call('st', 'POST', '/v1/telemetry', { points: [{ aircraftId: id, ts: fix, lat: 0.004, lon: 0.006, altM: 50, batteryPct: 80 }] });
  assert.equal(await reportTime(), fix, 'a buffered point is reported with its own time');

  await call('st', 'POST', `/v1/aircraft/${id}/dock`, { stationId: station, bay: 0, batteryPct: 60 });
  assert.equal(await reportTime(), fix, 'docking does not make the old position current');
  await ready();
  assert.equal(await reportTime(), fix, 'a docked status report does not either');

  await launch('second');
  assert.equal(await reportTime(), fix, 'until the new flight reports, the position is still the old one');
});
