import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { openDb, tx, type DB } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { decodeSpacePacket, encodeSpacePacket, POLLEN_MAP_APID, SEG_UNSEGMENTED } from '../src/mapping/ccsds.ts';
import { checkIn, freshMonitor } from '../src/mapping/fdir.ts';
import { pointToPlaneTranslation } from '../src/mapping/icp.ts';
import { selectLandingSite } from '../src/mapping/landing.ts';

test('CCSDS primary header matches the cFE length and bit layout', () => {
  const payload = Buffer.from('POLLEN', 'utf8');
  const packet = encodeSpacePacket({
    version: 0, command: false, secondaryHeader: false, apid: POLLEN_MAP_APID,
    sequenceFlags: SEG_UNSEGMENTED, sequenceCount: 7, payload,
  });
  assert.equal(packet.length, 6 + payload.length);
  assert.equal(packet.readUInt16BE(4), packet.length - 7);
  const back = decodeSpacePacket(packet);
  assert.equal(back.command, false);
  assert.equal(back.apid, POLLEN_MAP_APID);
  assert.equal(back.sequenceFlags, SEG_UNSEGMENTED);
  assert.equal(back.sequenceCount, 7);
  assert.equal(back.payload.toString(), 'POLLEN');
  const cmd = encodeSpacePacket({ ...back, command: true, payload });
  assert.equal(decodeSpacePacket(cmd).command, true);
});

test('point-to-plane translation recovers a floor offset and leaves the in-plane slide alone', () => {
  const target = [];
  const source = [];
  for (let x = -1; x <= 1; x += 0.5) {
    for (let y = -1; y <= 1; y += 0.5) {
      target.push({ x, y, z: 0 });
      source.push({ x: x + 0.35, y, z: 0.12 });
    }
  }
  const t = pointToPlaneTranslation(source, target, 1);
  assert.ok(t);
  assert.ok(Math.abs(t.z + 0.12) < 0.02, `z ${t.z}`);
  assert.ok(Math.abs(t.x) < 0.05, `x ${t.x}`);
});

test('landing advisory prefers the flat patch and refuses the spike', () => {
  const points = [];
  for (let x = -2; x <= 2; x += 0.5) for (let y = -2; y <= 2; y += 0.5) points.push({ x, y, z: 0 });
  points.push({ x: 6, y: 0, z: 2 }, { x: 6.4, y: 0, z: 0 }, { x: 5.6, y: 0.4, z: 0.2 }, { x: 6, y: -0.4, z: 1.2 });
  const site = selectLandingSite(points, { x: 0, y: 0, z: 5 });
  assert.equal(site.advisoryOnly, true);
  assert.equal(site.status, 'clear');
  assert.ok(site.site);
  assert.ok(Math.hypot(site.site.x, site.site.y) < 2, `${site.site.x},${site.site.y}`);
  assert.ok(site.site.slopeDeg < 8);
});

test('HS check-in faults once on the third miss and rearms on a healthy sample', () => {
  let state = freshMonitor(3);
  let faults = 0;
  for (let i = 0; i < 4; i++) {
    const step = checkIn(state, false);
    state = step.state;
    if (step.fault) faults++;
  }
  assert.equal(faults, 1);
  assert.equal(state.countdown, 0);
  const healed = checkIn(state, true);
  assert.equal(healed.fault, false);
  assert.equal(healed.state.countdown, 3);
});

test('a starved LiDAR raises a sensor advisory and does not move the aircraft', async () => {
  const db: DB = openDb();
  const app: FastifyInstance = buildApp(db, { odin: {} });
  const keys: Record<string, string> = {};
  tx(db, () => { keys.cmd = createApiKey(db, 't', 'alpha', 'commander').key; });
  const call = async (method: string, url: string, payload?: unknown, who = keys.cmd) => {
    const res = await app.inject({ method: method as 'GET', url, payload: payload as never, headers: { 'x-api-key': who } });
    assert.ok(res.statusCode < 300, `${method} ${url} -> ${res.statusCode} ${res.body}`);
    return res.json();
  };
  const st = await call('POST', '/v1/stations', { callsign: 'FLOWER-HS', kind: 'fixed', lat: 0, lon: 0, bayCount: 2 });
  const ac = await call('POST', '/v1/aircraft', { serial: 'PLN-HS', stationId: st.id, bay: 0 });
  const map = await call('POST', '/v1/maps', { name: 'pad', stationId: st.id, originLat: 0, originLon: 0, originAltM: 0, resolutionM: 0.5 });
  const pose = { x: 0, y: 0, z: 1, yaw: 0 };
  let last: { monitor: { fault: boolean; countdown: number } } | null = null;
  for (let i = 0; i < 3; i++) {
    last = await call('POST', `/v1/maps/${map.id}/lidar`, {
      aircraftId: ac.id, sensorId: 'os1', vendor: 'cartesian', pose, points: [{ x: 2, y: 0, z: 0 }],
    });
  }
  assert.equal(last?.monitor.fault, true);
  assert.equal(last?.monitor.countdown, 0);
  const alerts = await call('GET', '/v1/alerts?open=true');
  assert.ok(alerts.some((a: { kind: string }) => a.kind === 'sensor_fault'));
  assert.equal((await call('GET', `/v1/aircraft/${ac.id}`)).state, 'docked');
  const packet = await call('GET', `/v1/maps/${map.id}/ccsds`);
  assert.equal(packet.command, false);
  assert.equal(packet.apid, POLLEN_MAP_APID);
  const decoded = decodeSpacePacket(Buffer.from(packet.hex, 'hex'));
  assert.equal(decoded.command, false);
  assert.match(decoded.payload.toString(), /occupied=/);
  const landing = await call('GET', `/v1/maps/${map.id}/landing-site?x=0&y=0&z=1`);
  assert.equal(landing.advisoryOnly, true);
  await app.close();
});

test('freshMonitor rejects NaN, fractional, infinite and non-positive cycle counts', () => {
  for (const bad of [NaN, 1.5, Infinity, 0, -1]) assert.throws(() => freshMonitor(bad), RangeError);
  assert.equal(freshMonitor(1).countdown, 1);
});
