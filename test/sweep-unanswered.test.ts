import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { COMMAND_TTL_S, loadOrCreateSigner } from '../src/commands.ts';
import { sweep } from '../src/domain/missions.ts';

const area = [[0.001, 0], [0.004, 0], [0.004, 0.003], [0.001, 0.003]];
const afterTtl = () => Date.now() + (COMMAND_TTL_S + 1) * 1000;

/** One station, one aircraft, one launched mission. */
async function launched() {
  const db = openDb();
  const app = buildApp(db, { signer: loadOrCreateSigner(), odin: {} });
  const keys: Record<string, string> = {};
  tx(db, () => {
    keys.cmd = createApiKey(db, 'test', 'alpha', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
  });
  const call = async (who: string, method: 'GET' | 'POST', url: string, payload?: object) => {
    const res = await app.inject({ method, url, payload, headers: { 'x-api-key': keys[who] } });
    assert.ok(res.statusCode < 300, `${method} ${url} -> ${res.statusCode} ${res.body}`);
    return res.body ? res.json() : null;
  };
  const station = (await call('cmd', 'POST', '/v1/stations', { callsign: 'S1', kind: 'fixed', lat: 0, lon: 0, bayCount: 2 })).id;
  keys.station = (await call('cmd', 'POST', '/v1/keys', { name: 's1', role: 'station', stationId: station })).key;
  await call('station', 'POST', `/v1/stations/${station}/heartbeat`, {});
  const aircraft = (await call('op', 'POST', '/v1/aircraft', { serial: 'R-0', stationId: station, bay: 0 })).id;
  await call('station', 'POST', `/v1/aircraft/${aircraft}/status`, { batteryPct: 100, state: 'ready' });
  const mission = (await call('op', 'POST', '/v1/missions', { name: 'silent', stationId: station, area, minAltM: 10,
    maxAltM: 100, maxDurationS: 3600, cellSizeM: 100, requestedAircraft: 1 })).id;
  await call('op', 'POST', `/v1/missions/${mission}/submit`);
  await call('cmd', 'POST', `/v1/missions/${mission}/approve`);
  await call('op', 'POST', `/v1/missions/${mission}/launch`);
  // open=false includes acknowledged alerts, so a repeat cannot hide behind an earlier one.
  const alerts = async (kind: string) => (await call('op', 'GET', '/v1/alerts?open=false')).filter((a: any) => a.kind === kind);
  return { db, app, call, station, aircraft, mission, alerts };
}

test('an aircraft that never reports after a launch order raises launch_stalled once', async () => {
  const t = await launched();
  sweep(t.db);
  assert.deepEqual(await t.alerts('launch_stalled'), []);
  sweep(t.db, afterTtl());
  sweep(t.db, afterTtl());
  const found = await t.alerts('launch_stalled');
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'critical');
  assert.equal(found[0].aircraftId, t.aircraft);
  await t.app.close();
});

test('a recall nobody answers raises command_unacked once, even after it is acknowledged', async () => {
  const t = await launched();
  await t.call('op', 'POST', `/v1/missions/${t.mission}/recall`, {});
  sweep(t.db);
  assert.deepEqual(await t.alerts('command_unacked'), []);
  sweep(t.db, afterTtl());
  const [alert] = await t.alerts('command_unacked');
  assert.equal(alert.severity, 'critical');
  assert.equal(alert.stationId, t.station);
  assert.equal(alert.missionId, t.mission);
  assert.match(alert.detail, /^recall command \d+: expired/);
  await t.call('op', 'POST', `/v1/alerts/${alert.id}/ack`, {});
  sweep(t.db, afterTtl());
  assert.equal((await t.alerts('command_unacked')).length, 1);
  await t.app.close();
});

test('an answered recall raises no command_unacked alert', async () => {
  const t = await launched();
  await t.call('op', 'POST', `/v1/missions/${t.mission}/recall`, {});
  const commands = await t.call('station', 'GET', `/v1/stations/${t.station}/commands`);
  const recall = commands.find((c: any) => c.body.kind === 'recall');
  await t.call('station', 'POST', `/v1/stations/${t.station}/commands/${recall.body.id}/ack`, { status: 'executed' });
  sweep(t.db, afterTtl());
  assert.deepEqual(await t.alerts('command_unacked'), []);
  await t.app.close();
});
