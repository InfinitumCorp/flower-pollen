/**
 * Shippable ISR path: ARGUS survey tasking stays a draft until humans approve,
 * and ODIN fleet reporting sends ownship positions only.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { openDb, one, tx, type DB } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { DECISION_KINDS } from '../src/domain/reports.ts';
import { VERSION } from '../src/release.ts';

const TOKEN = 'ship-token';
const ARGUS_TOKEN = 'argus-observe-test-token';
const area = [[0.001, 0], [0.01, 0], [0.01, 0.009], [0.001, 0.009]];
const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string;

let db: DB;
let app: FastifyInstance;
let mock: http.Server;
let base = '';
const keys: Record<string, string> = {};
const ids: Record<string, string> = {};
const received: Array<{ path: string; auth: string | undefined; body: any }> = [];

const taskBody = (over: Record<string, unknown> = {}) => ({
  source: 'argus',
  externalId: 'argus-survey-1',
  kind: 'survey',
  name: 'Sector A survey',
  stationId: ids.station,
  area,
  minAltM: 30,
  maxAltM: 120,
  maxDurationS: 1800,
  cellSizeM: 100,
  requestedAircraft: 1,
  ...over,
});

const call = async (who: string | null, method: string, url: string, payload?: unknown) => {
  const res = await app.inject({
    method: method as any, url, payload: payload as any,
    headers: who ? { 'x-api-key': keys[who] } : {},
  });
  return { status: res.statusCode, body: res.body ? res.json() : null };
};
const ok = async (who: string, method: string, url: string, payload?: unknown) => {
  const r = await call(who, method, url, payload);
  assert.ok(r.status < 300, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

before(async () => {
  mock = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : null;
      const auth = req.headers.authorization;
      received.push({ path: req.url ?? '', auth, body });
      // Each peer accepts only its own credential: the ARGUS adapter never sees the ODIN token.
      if (auth !== `Bearer ${req.url === '/observe' ? ARGUS_TOKEN : TOKEN}`) {
        res.writeHead(401).end('{}');
        return;
      }
      if (body && typeof body === 'object' && String(body.externalId ?? '').includes('fail')) {
        res.writeHead(503).end('{}');
        return;
      }
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;

  db = openDb();
  app = buildApp(db, {
    odin: { feedUrl: `${base}/feeds`, feedToken: TOKEN, argusUrl: `${base}/observe`, argusToken: ARGUS_TOKEN },
    taskStatus: { url: `${base}/task-status`, token: TOKEN },
  });
  tx(db, () => {
    keys.cmdA = createApiKey(db, 'test', 'alpha', 'commander').key;
    keys.cmdB = createApiKey(db, 'test', 'bravo', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
    keys.aud = createApiKey(db, 'test', 'audrey', 'auditor').key;
    keys.agent = createApiKey(db, 'test', 'openclaw', 'agent').key;
  });
  ids.station = (await ok('cmdA', 'POST', '/v1/stations', { callsign: 'FLOWER-A', kind: 'portable', lat: 0, lon: 0, bayCount: 4 })).id;
  ids.other = (await ok('cmdA', 'POST', '/v1/stations', { callsign: 'FLOWER-B', kind: 'fixed', lat: 1, lon: 1, bayCount: 2 })).id;
  keys.st = (await ok('cmdA', 'POST', '/v1/keys', { name: 'flower-a', role: 'station', stationId: ids.station })).key;
  keys.stB = (await ok('cmdA', 'POST', '/v1/keys', { name: 'flower-b', role: 'station', stationId: ids.other })).key;
  await ok('st', 'POST', `/v1/stations/${ids.station}/heartbeat`, { status: 'online' });
  ids.aircraft = (await ok('op', 'POST', '/v1/aircraft', { serial: 'PLN-SHIP', stationId: ids.station, bay: 0 })).id;
  await ok('st', 'POST', `/v1/aircraft/${ids.aircraft}/status`, { batteryPct: 100, state: 'ready' });
});

after(async () => {
  await app.close();
  await new Promise<void>((resolve, reject) => mock.close((err) => err ? reject(err) : resolve()));
});

test('health stays a liveness probe and release carries the version without secrets', async () => {
  assert.equal(VERSION, pkgVersion);
  const health = await app.inject({ method: 'GET', url: '/health' });
  assert.deepEqual(health.json(), { ok: true, service: 'flower-pollen' });
  assert.equal((await call(null, 'GET', '/v1/release')).status, 401);
  const rel = await ok('aud', 'GET', '/v1/release');
  assert.equal(rel.version, pkgVersion);
  assert.equal(rel.humanApproval, true);
  assert.equal(rel.twoPersonRule, true);
  assert.equal(rel.weapons, false);
  assert.equal(rel.capabilities.argusTasking, true);
  assert.equal(rel.capabilities.odinReporting, true);
  assert.equal(rel.capabilities.px4Mavlink, true);
  assert.equal(rel.capabilities.lidarSonar, true);
  assert.equal(rel.configured.px4Enabled, false);
  assert.equal(rel.configured.odinFeed, true);
  assert.equal(rel.configured.argusObserve, true);
  assert.equal(rel.configured.argusTaskStatus, true);
  const text = JSON.stringify(rel);
  assert.equal(text.includes(TOKEN), false);
  assert.equal(text.includes('http'), false);
});

test('ARGUS survey tasking creates a draft and does not launch', async () => {
  assert.equal((await call('agent', 'POST', '/v1/tasking', taskBody())).status, 403);
  assert.equal((await call('aud', 'POST', '/v1/tasking', taskBody())).status, 403);
  assert.equal((await call('st', 'POST', '/v1/tasking', taskBody())).status, 403);
  assert.equal((await call('op', 'POST', '/v1/tasking', taskBody({ kind: 'engage' }))).status, 400);
  assert.equal((await call('op', 'POST', '/v1/tasking', taskBody({ weapon: 'none' }))).status, 400);

  const created = await call('cmdA', 'POST', '/v1/tasking', taskBody({ note: 'sector A' }));
  assert.equal(created.status, 201);
  const task = created.body;
  assert.equal(task.kind, 'survey');
  assert.equal(task.missionStatus, 'draft');
  assert.equal(task.approval, 'required');
  assert.equal(task.humanApproval, true);
  assert.equal(task.autoLaunch, false);
  assert.equal(task.weapons, false);
  ids.task = task.id;
  ids.mission = task.missionId;
  assert.equal(Number(one(db, 'SELECT COUNT(*) AS n FROM station_commands')!.n), 0);
  assert.equal((await call('op', 'POST', `/v1/missions/${ids.mission}/launch`)).status, 409);

  const again = await call('op', 'POST', '/v1/tasking', taskBody({ name: 'different name' }));
  assert.equal(again.status, 200);
  assert.equal(again.body.missionId, ids.mission);
  assert.equal((await ok('op', 'GET', `/v1/missions/${ids.mission}`)).name, 'Sector A survey');

  const listed = await ok('agent', 'GET', '/v1/tasking?externalId=argus-survey-1');
  assert.equal(listed.length, 1);
  assert.equal((await ok('stB', 'GET', '/v1/tasking')).length, 0);
  assert.equal((await call('stB', 'GET', `/v1/tasking/${ids.task}`)).status, 403);
  assert.equal((await ok('st', 'GET', `/v1/tasking/${ids.task}`)).missionId, ids.mission);
});

test('the tasked mission still needs a different commander before launch', async () => {
  await ok('cmdA', 'POST', `/v1/missions/${ids.mission}/submit`);
  assert.equal((await call('cmdA', 'POST', `/v1/missions/${ids.mission}/approve`)).status, 403);
  await ok('cmdB', 'POST', `/v1/missions/${ids.mission}/approve`);
  const launched = await ok('op', 'POST', `/v1/missions/${ids.mission}/launch`);
  assert.equal(launched.status, 'active');
  const task = await ok('agent', 'GET', `/v1/tasking/${ids.task}`);
  assert.equal(task.missionStatus, 'active');
  assert.equal(task.approval, 'granted');
  assert.equal(task.autoLaunch, false);
  assert.ok(Number(one(db, 'SELECT COUNT(*) AS n FROM station_commands')!.n) > 0);
});

test('task status posts the survey document and does not describe a threat', async () => {
  received.length = 0;
  const stored = await buildApp(db, { odin: {}, taskStatus: {} });
  try {
    const quiet = await stored.inject({
      method: 'POST', url: `/v1/tasking/${ids.task}/notify`, headers: { 'x-api-key': keys.op },
    });
    assert.equal(quiet.statusCode, 200);
    assert.equal(quiet.json().delivery, 'stored');
    assert.equal(quiet.json().httpStatus, null);
  } finally {
    await stored.close();
  }
  assert.equal(received.length, 0);

  const sent = await ok('op', 'POST', `/v1/tasking/${ids.task}/notify`);
  assert.equal(sent.delivery, 'posted');
  assert.equal(sent.httpStatus, 204);
  const post = received.find((r) => r.path === '/task-status');
  assert.ok(post);
  assert.equal(post.auth, `Bearer ${TOKEN}`);
  assert.equal(post.body.schema, 'infinitum.pollen.survey-task-status.v1');
  assert.equal(post.body.kind, 'survey');
  assert.equal(post.body.weapons, false);
  assert.equal(post.body.autoLaunch, false);
  assert.equal(post.body.humanApproval, true);
  assert.equal(post.body.is_potential_threat, undefined);
  assert.equal(JSON.stringify(sent).includes(TOKEN), false);

  const failed = await call('cmdA', 'POST', '/v1/tasking', taskBody({ externalId: 'argus-survey-fail', name: 'will fail notify' }));
  assert.equal(failed.status, 201);
  const bad = await ok('op', 'POST', `/v1/tasking/${failed.body.id}/notify`);
  assert.equal(bad.delivery, 'failed');
  assert.equal(bad.httpStatus, 503);
  assert.equal(bad.task.missionStatus, 'draft');
});

test('ODIN fleet report is ownship positions and an agent cannot publish it', async () => {
  const beforeFix = await ok('agent', 'GET', '/v1/reports/odin');
  assert.ok(beforeFix.reports.some((r: any) => r.callsign === 'FLOWER-A' && r.kind === 'position'));
  assert.equal(beforeFix.reports.some((r: any) => r.callsign === 'PLN-SHIP'), false);

  await ok('st', 'POST', '/v1/telemetry', { points: [{ aircraftId: ids.aircraft, lon: 0.006, lat: 0.005, altM: 60, batteryPct: 90 }] });
  const preview = await ok('st', 'GET', '/v1/reports/odin');
  assert.deepEqual(preview.reports.map((r: any) => r.callsign).sort(), ['FLOWER-A', 'PLN-SHIP']);
  for (const r of preview.reports) {
    assert.equal(r.kind, 'position');
    assert.equal(r.affiliation, 'friendly');
    assert.equal(r.source, 'json:flower-pollen');
    assert.ok(!DECISION_KINDS.includes(r.kind));
    assert.ok(r.detail.length <= 280);
  }
  const other = await ok('stB', 'GET', '/v1/reports/odin');
  assert.deepEqual(other.reports.map((r: any) => r.callsign), ['FLOWER-B']);

  assert.equal((await call('agent', 'POST', '/v1/reports/odin')).status, 403);
  received.length = 0;
  const published = await ok('op', 'POST', '/v1/reports/odin');
  assert.equal(published.delivery, 'posted');
  assert.equal(published.httpStatus, 204);
  assert.ok(published.reports >= 2);
  const feed = received.find((r) => r.path === '/feeds');
  assert.ok(feed);
  assert.equal(feed.auth, `Bearer ${TOKEN}`);
  assert.ok(Array.isArray(feed.body.reports));
  assert.ok(feed.body.reports.every((r: any) => r.kind === 'position'));
  assert.equal(feed.body.observations, undefined);
  assert.equal(JSON.stringify(published).includes(TOKEN), false);
});
