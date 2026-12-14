import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { closeDb, openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { loadOrCreateSigner } from '../src/commands.ts';

const good = 'a'.repeat(64);
const bad = 'c'.repeat(64);
let app: FastifyInstance;
const keys: Record<string, string> = {};
let station = '';

const call = async (who: string, method: 'GET' | 'POST', url: string, payload?: object) => {
  const res = await app.inject({ method, url, payload, headers: { 'x-api-key': keys[who] } });
  return { status: res.statusCode, body: res.body ? res.json() : null };
};
const ok = async (who: string, method: 'GET' | 'POST', url: string, payload?: object) => {
  const res = await call(who, method, url, payload);
  assert.ok(res.status < 300, `${method} ${url} -> ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
let bay = 0;
const addAircraft = async () =>
  (await ok('op', 'POST', '/v1/aircraft', { serial: `Q-${bay}`, stationId: station, bay: bay++ })).id as string;
const install = (id: string, sha256: string) => call('station', 'POST', `/v1/aircraft/${id}/firmware`, { version: 'q-1', sha256 });
const maintenance = (who: string, id: string, action: 'enter' | 'exit') =>
  call(who, 'POST', `/v1/aircraft/${id}/maintenance`, { action });
const view = (id: string) => ok('op', 'GET', `/v1/aircraft/${id}`);

before(async () => {
  const db = openDb();
  app = buildApp(db, { signer: loadOrCreateSigner(), odin: {} });
  tx(db, () => {
    keys.cmd = createApiKey(db, 'test', 'alpha', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
  });
  station = (await ok('cmd', 'POST', '/v1/stations', { callsign: 'Q1', kind: 'fixed', lat: 0, lon: 0, bayCount: 8 })).id;
  keys.station = (await ok('cmd', 'POST', '/v1/keys', { name: 'q1', role: 'station', stationId: station })).key;
  await ok('cmd', 'POST', '/v1/firmware', { target: 'aircraft', version: 'q-1', sha256: good });
});
after(() => app.close());

test('a Flower cannot lift a firmware quarantine itself', async () => {
  const id = await addAircraft();
  assert.equal((await install(id, bad)).status, 409);
  assert.equal((await maintenance('station', id, 'exit')).status, 403);
  const a = await view(id);
  assert.equal(a.state, 'maintenance');
  assert.equal(a.quarantined, true);
});

test('installing the attested image lets the Flower return the aircraft to service', async () => {
  const id = await addAircraft();
  await install(id, bad);
  assert.equal((await install(id, good)).status, 200);
  assert.equal((await view(id)).quarantined, false);
  assert.equal((await maintenance('station', id, 'exit')).status, 200);
});

test('an operator can lift a quarantine', async () => {
  const id = await addAircraft();
  await install(id, bad);
  assert.equal((await maintenance('op', id, 'exit')).status, 200);
  const a = await view(id);
  assert.equal(a.state, 'docked');
  assert.equal(a.quarantined, false);
});

test('a quarantined aircraft is never launched, and a mismatch on a lost one still raises its alert', async () => {
  const id = await addAircraft();
  await ok('station', 'POST', `/v1/stations/${station}/heartbeat`, {});
  await ok('station', 'POST', `/v1/aircraft/${id}/status`, { batteryPct: 100, state: 'ready' });
  const area = [[0.001, 0], [0.004, 0], [0.004, 0.003], [0.001, 0.003]];
  const mission = async () => {
    const m = await ok('op', 'POST', '/v1/missions', { name: 'q', stationId: station, area, minAltM: 10, maxAltM: 100,
      maxDurationS: 600, cellSizeM: 100, requestedAircraft: 1 });
    await ok('op', 'POST', `/v1/missions/${m.id}/submit`);
    await ok('cmd', 'POST', `/v1/missions/${m.id}/approve`);
    return m.id as string;
  };
  await ok('op', 'POST', `/v1/missions/${await mission()}/launch`);
  await ok('op', 'POST', `/v1/aircraft/${id}/lost`, { reason: 'link lost' });

  assert.equal((await install(id, bad)).status, 409);
  const alerts = await ok('op', 'GET', '/v1/alerts');
  assert.ok(alerts.some((x: any) => x.kind === 'firmware_hash_mismatch' && x.aircraftId === id));

  // Recovered, then charged: still quarantined.
  await ok('station', 'POST', `/v1/aircraft/${id}/dock`, { stationId: station, bay: 7, batteryPct: 100 });
  await ok('station', 'POST', `/v1/aircraft/${id}/status`, { batteryPct: 100, state: 'ready' });
  const readiness = await ok('op', 'GET', `/v1/stations/${station}/readiness`);
  assert.equal(readiness.aircraft.find((x: any) => x.id === id).action, 'inspect');
  assert.equal((await call('op', 'POST', `/v1/missions/${await mission()}/launch`)).status, 409);
});

test('a database from before the flag keeps its quarantined aircraft quarantined', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-q-'));
  const path = join(dir, 'fp.db');
  try {
    const old = openDb(path);
    old.exec(`INSERT INTO stations (id, callsign, kind, lat, lon, bay_count, created_at) VALUES ('s','S','fixed',0,0,2,'t');
      INSERT INTO aircraft (id, serial, station_id, bay, state, created_at) VALUES ('a','A','s',0,'maintenance','t');
      INSERT INTO alerts (kind, severity, aircraft_id, detail, created_at) VALUES ('firmware_hash_mismatch','critical','a','x','t');
      ALTER TABLE aircraft DROP COLUMN quarantined;`);
    closeDb(old);
    const db = openDb(path);
    assert.equal(db.prepare(`SELECT quarantined FROM aircraft WHERE id = 'a'`).get()!.quarantined, 1);
    closeDb(db);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
