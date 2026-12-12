import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { openDb, tx, type DB } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';

let db: DB;
let app: FastifyInstance;
const keys: Record<string, string> = {};
const ids: Record<string, string> = {};

const call = async (who: string | null, method: string, url: string, payload?: unknown) => {
  const res = await app.inject({
    method: method as 'GET', url, payload: payload as never,
    headers: who ? { 'x-api-key': keys[who] } : {},
  });
  return { status: res.statusCode, body: res.body ? res.json() : null, text: res.body };
};
const ok = async (who: string, method: string, url: string, payload?: unknown) => {
  const r = await call(who, method, url, payload);
  assert.ok(r.status < 300, `${method} ${url} -> ${r.status} ${r.text}`);
  return r.body;
};

const wall = () => {
  const points = [];
  for (let y = -1; y <= 1; y += 0.5) {
    for (let z = -1; z <= 1; z += 0.5) points.push({ x: 5, y, z, intensity: 1 });
  }
  return points;
};

before(() => {
  db = openDb();
  app = buildApp(db, { odin: {} });
  tx(db, () => {
    keys.cmdA = createApiKey(db, 'test', 'alpha', 'commander').key;
    keys.cmdB = createApiKey(db, 'test', 'bravo', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
  });
});
after(() => app.close());

test('station lidar and sonar build a map without moving the aircraft or the mission', async () => {
  const st = await ok('cmdA', 'POST', '/v1/stations', { callsign: 'FLOWER-L', kind: 'portable', lat: 38.9, lon: -77.2, bayCount: 4 });
  ids.station = st.id;
  const other = await ok('cmdA', 'POST', '/v1/stations', { callsign: 'FLOWER-M', kind: 'fixed', lat: 1, lon: 1, bayCount: 2 });
  keys.st = (await ok('cmdA', 'POST', '/v1/keys', { name: 'flower-l', role: 'station', stationId: st.id })).key;
  keys.st2 = (await ok('cmdA', 'POST', '/v1/keys', { name: 'flower-m', role: 'station', stationId: other.id })).key;
  keys.agent = (await ok('cmdA', 'POST', '/v1/keys', { name: 'openclaw', role: 'agent' })).key;
  const aircraft = await ok('op', 'POST', '/v1/aircraft', { serial: 'PLN-L0', stationId: st.id, bay: 0 });
  ids.aircraft = aircraft.id;
  const mission = await ok('op', 'POST', '/v1/missions', {
    name: 'map bench', stationId: st.id,
    area: [[-77.205, 38.9], [-77.195, 38.9], [-77.195, 38.908], [-77.205, 38.908]],
    noGo: [], minAltM: 30, maxAltM: 120, maxDurationS: 600, cellSizeM: 200, requestedAircraft: 1,
  });
  ids.mission = mission.id;
  await ok('op', 'POST', `/v1/missions/${mission.id}/submit`);

  const map = await ok('op', 'POST', '/v1/maps', {
    name: 'north pad', stationId: st.id, missionId: mission.id,
    originLat: 38.9, originLon: -77.2, originAltM: 10, resolutionM: 0.5,
  });
  ids.map = map.id;
  assert.equal((await call('agent', 'POST', '/v1/maps', { name: 'nope', originLat: 0, originLon: 0 })).status, 403);
  assert.equal((await call('st2', 'POST', `/v1/maps/${map.id}/lidar`, {
    aircraftId: aircraft.id, sensorId: 'mid360', vendor: 'livox', pose: { x: 0, y: 0, z: 0, yaw: 0 }, points: wall(),
  })).status, 403);

  const pose = { x: 0, y: 0, z: 0, yaw: 0 };
  const lidar = await ok('st', 'POST', `/v1/maps/${map.id}/lidar`, {
    aircraftId: aircraft.id, sensorId: 'mid360', vendor: 'livox', pose, points: wall(),
  });
  assert.ok(lidar.occupied > 0);
  assert.equal(lidar.registration, null);
  const at = await ok('op', 'GET', `/v1/maps/${map.id}/query?x=5.1&y=0&z=0`);
  assert.equal(at.occupancy, 'occupied');
  const off = await ok('op', 'GET', `/v1/maps/${map.id}/query?x=0&y=8&z=0`);
  assert.equal(off.occupancy, 'unknown');

  const beams = [
    { id: 'fwd', azimuthRad: 0, elevationRad: 0, minRangeM: 0.15, maxRangeM: 12 },
    { id: 'down', azimuthRad: 0, elevationRad: -1.2, minRangeM: 0.1, maxRangeM: 12 },
  ];
  const clear = await ok('st', 'POST', `/v1/maps/${map.id}/sonar`, {
    aircraftId: aircraft.id, arrayId: 'us-4', pose, beams,
    returns: [{ beamId: 'fwd', rangeM: 5 }, { beamId: 'down', rangeM: 4 }],
  });
  assert.equal(clear.advisory.landing, 'clear');
  assert.equal(clear.advisory.advisoryOnly, true);
  const noisy = await ok('st', 'POST', `/v1/maps/${map.id}/sonar`, {
    aircraftId: aircraft.id, arrayId: 'us-4', pose, beams,
    returns: [{ beamId: 'fwd', rangeM: 5.2 }, { beamId: 'down', rangeM: 4.1 }],
  });
  assert.equal(noisy.filtered.find((f: { beamId: string }) => f.beamId === 'fwd').accepted, true);
  const jump = await ok('st', 'POST', `/v1/maps/${map.id}/sonar`, {
    aircraftId: aircraft.id, arrayId: 'us-4', pose, beams,
    returns: [{ beamId: 'fwd', rangeM: 11 }, { beamId: 'down', rangeM: 0.4 }],
  });
  assert.equal(jump.filtered.find((f: { beamId: string }) => f.beamId === 'fwd').reason, 'range jump');
  assert.equal(jump.advisory.landing, 'abort');
  assert.equal(jump.advisory.closeQuarters, 'stop');
  assert.equal((await ok('op', 'GET', `/v1/aircraft/${aircraft.id}`)).state, 'docked');
  const alerts = await ok('op', 'GET', '/v1/alerts?open=true');
  assert.ok(alerts.some((a: { kind: string }) => a.kind === 'obstacle_proximity'));
  assert.equal((await ok('op', 'GET', `/v1/missions/${mission.id}`)).status, 'pending_approval');
  assert.equal((await call('op', 'POST', `/v1/missions/${mission.id}/approve`)).status, 403);

  const otherMap = await ok('op', 'POST', '/v1/maps', {
    name: 'east pad', stationId: st.id, originLat: 38.9, originLon: -77.2, originAltM: 10, resolutionM: 0.5,
  });
  await ok('st', 'POST', `/v1/maps/${otherMap.id}/sonar`, {
    aircraftId: aircraft.id, arrayId: 'us-4', pose: { x: 12, y: 0, z: 0, yaw: 0 },
    beams: [{ id: 'fwd', azimuthRad: 0, elevationRad: 0, maxRangeM: 8 }],
    returns: [{ beamId: 'fwd', rangeM: 2 }],
  });
  const fused = await ok('op', 'POST', `/v1/maps/${map.id}/fuse`, { sourceMapId: otherMap.id });
  assert.ok(fused.occupied > lidar.occupied);
  assert.equal((await call('agent', 'POST', `/v1/maps/${map.id}/fuse`, { sourceMapId: otherMap.id })).status, 403);
  assert.equal((await call('agent', 'POST', `/v1/maps/${map.id}/publish`)).status, 403);

  const exp = await app.inject({ method: 'GET', url: `/v1/maps/${map.id}/export?format=pcd`, headers: { 'x-api-key': keys.op } });
  assert.equal(exp.statusCode, 200);
  assert.match(exp.body, /VERSION 0\.7/);
  assert.match(exp.body, /DATA ascii/);
  const ply = await app.inject({ method: 'GET', url: `/v1/maps/${map.id}/export?format=ply`, headers: { 'x-api-key': keys.op } });
  assert.match(ply.body, /end_header/);
  const feeds = await ok('agent', 'GET', `/v1/maps/${map.id}/feeds`);
  assert.ok(feeds.reports.every((r: { kind: string }) => r.kind === 'position' || r.kind === 'contact'));
  assert.ok(feeds.reports.some((r: { kind: string; callsign?: string }) => r.kind === 'position' && r.callsign === 'PLN-L0'));
  assert.ok(feeds.argusObservations.every((o: { is_potential_threat: boolean }) => o.is_potential_threat === false));
  assert.equal(feeds.mapLayer.schema, 'infinitum.pollen.map-layer.v1');
});
