import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { loadOrCreateSigner } from '../src/commands.ts';

const area = [[0.001, 0], [0.004, 0], [0.004, 0.003], [0.001, 0.003]];
let app: FastifyInstance;
const keys: Record<string, string> = {};
const ids: Record<string, string> = {};

const call = async (who: string, method: 'GET' | 'POST', url: string, payload?: object) => {
  const res = await app.inject({ method, url, payload, headers: { 'x-api-key': keys[who] } });
  assert.ok(res.statusCode < 300, `${method} ${url} -> ${res.statusCode} ${res.body}`);
  return res.body ? res.json() : null;
};
const refusals = async () => (await call('op', 'GET', '/v1/alerts')).filter((a: any) => a.kind === 'command_rejected');
const commands = () => call('station', 'GET', `/v1/stations/${ids.station}/commands`);
const ack = (commandId: string, status: 'executed' | 'rejected', detail?: string) =>
  call('station', 'POST', `/v1/stations/${ids.station}/commands/${commandId}/ack`, { status, detail });

before(async () => {
  const db = openDb();
  app = buildApp(db, { signer: loadOrCreateSigner(), odin: {} });
  tx(db, () => {
    keys.cmd = createApiKey(db, 'test', 'alpha', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
  });
  ids.station = (await call('cmd', 'POST', '/v1/stations', { callsign: 'S1', kind: 'fixed', lat: 0, lon: 0, bayCount: 2 })).id;
  keys.station = (await call('cmd', 'POST', '/v1/keys', { name: 's1', role: 'station', stationId: ids.station })).key;
  await call('station', 'POST', `/v1/stations/${ids.station}/heartbeat`, {});
  ids.aircraft = (await call('op', 'POST', '/v1/aircraft', { serial: 'R-0', stationId: ids.station, bay: 0 })).id;
  await call('station', 'POST', `/v1/aircraft/${ids.aircraft}/status`, { batteryPct: 100, state: 'ready' });
  ids.mission = (await call('op', 'POST', '/v1/missions', { name: 'refusal', stationId: ids.station, area, minAltM: 10,
    maxAltM: 100, maxDurationS: 600, cellSizeM: 100, requestedAircraft: 1 })).id;
  await call('op', 'POST', `/v1/missions/${ids.mission}/submit`);
  await call('cmd', 'POST', `/v1/missions/${ids.mission}/approve`);
  await call('op', 'POST', `/v1/missions/${ids.mission}/launch`);
});
after(() => app.close());

test('an executed command raises no alert', async () => {
  const [launch] = await commands();
  await ack(launch.body.id, 'executed');
  assert.deepEqual(await refusals(), []);
});

test('a refused task raises a warning', async () => {
  const task = (await commands()).find((c: any) => c.body.kind === 'task');
  await ack(task.body.id, 'rejected', 'storage full');
  const [alert] = await refusals();
  assert.equal(alert.severity, 'warning');
  assert.equal(alert.stationId, ids.station);
  assert.equal(alert.missionId, ids.mission);
  assert.equal(alert.aircraftId, ids.aircraft);
  assert.match(alert.detail, /task.*storage full/);
});

test('a refused recall is critical: the aircraft may still be flying its task', async () => {
  await call('op', 'POST', `/v1/missions/${ids.mission}/recall`, {});
  const recall = (await commands()).find((c: any) => c.body.kind === 'recall');
  await ack(recall.body.id, 'rejected');
  const [alert] = await refusals(); // newest first
  assert.equal(alert.severity, 'critical');
  assert.match(alert.detail, /recall/);
});
