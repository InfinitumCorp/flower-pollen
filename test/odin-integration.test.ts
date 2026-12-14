/**
 * Fixture of the ODIN feed gate and an ARGUS observation adapter.
 *
 * The check follows the published feed contract (kind, lat/lon, confidence,
 * affiliation, detail length, operating-area box) and the ARGUS observation
 * columns. It is not a copy of either repository. A neutral high-confidence
 * obstacle settles without a decision point. A position report moves only an
 * own asset. Nothing in the batch is an approval.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { openDb, tx, type DB } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';

const AO = { originLat: 38.5, originLon: -77.6, sizeKm: 100 };
const TOKEN = 'odin-test-token';
const ARGUS_TOKEN = 'argus-observe-test-token';
const KINDS = new Set(['contact', 'field-report', 'comms-degraded', 'resupply-request', 'casevac-request', 'position']);
const AFF = new Set(['friendly', 'neutral', 'unknown']);

interface Track {
  id: string;
  pos: { x: number; y: number };
  affiliation: 'friendly' | 'neutral' | 'unknown';
  confidence: number;
}
interface Picture {
  assets: Array<{ callsign: string; pos: { x: number; y: number } }>;
  tracks: Track[];
  decisions: string[];
  accepted: number;
  rejected: string[];
}

function project(lat: number, lon: number) {
  const kmPerDegLat = 110.574;
  const midLat = AO.originLat + AO.sizeKm / kmPerDegLat / 2;
  const kmPerDegLon = 111.32 * Math.cos((midLat * Math.PI) / 180);
  return {
    x: ((lon - AO.originLon) * kmPerDegLon * 100) / AO.sizeKm,
    y: ((lat - AO.originLat) * kmPerDegLat * 100) / AO.sizeKm,
  };
}

function check(raw: unknown): { ok: true; report: Record<string, unknown> } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'not an object' };
  const r = raw as Record<string, unknown>;
  if (typeof r.source !== 'string' || r.source.length === 0 || r.source.length > 64) return { ok: false, reason: 'missing source' };
  if (!KINDS.has(String(r.kind))) return { ok: false, reason: `unknown kind ${String(r.kind)}` };
  if (typeof r.lat !== 'number' || r.lat < -90 || r.lat > 90) return { ok: false, reason: 'bad lat' };
  if (typeof r.lon !== 'number' || r.lon < -180 || r.lon > 180) return { ok: false, reason: 'bad lon' };
  if (typeof r.detail !== 'string') return { ok: false, reason: 'missing detail' };
  if (r.detail.length > 280) return { ok: false, reason: 'detail too long' };
  if (r.confidence !== undefined && (typeof r.confidence !== 'number' || r.confidence < 0 || r.confidence > 1)) return { ok: false, reason: 'confidence outside 0..1' };
  if (r.affiliation !== undefined && !AFF.has(String(r.affiliation))) return { ok: false, reason: 'bad affiliation' };
  if (r.kind === 'position' && typeof r.callsign !== 'string') return { ok: false, reason: 'position report without callsign' };
  return { ok: true, report: r };
}

function ingest(picture: Picture, reports: unknown[]) {
  for (const item of reports) {
    const c = check(item);
    if (!c.ok) {
      picture.rejected.push(c.reason);
      continue;
    }
    const pos = project(c.report.lat as number, c.report.lon as number);
    if (pos.x < 0 || pos.x > 100 || pos.y < 0 || pos.y > 100) {
      picture.rejected.push('outside the operating area');
      continue;
    }
    const callsign = c.report.callsign as string | undefined;
    const own = callsign ? picture.assets.find((a) => a.callsign === callsign) : undefined;
    if (c.report.kind === 'position') {
      if (!own) {
        picture.rejected.push(`no own asset called ${callsign}`);
        continue;
      }
      own.pos = pos;
      picture.accepted++;
      continue;
    }
    const confidence = (c.report.confidence as number | undefined) ?? 0.45;
    const hint = c.report.affiliation as Track['affiliation'] | undefined;
    const settled = hint && hint !== 'unknown' && confidence >= 0.8 ? hint : 'unknown';
    let track = picture.tracks.find((t) => Math.hypot(t.pos.x - pos.x, t.pos.y - pos.y) <= 4);
    if (!track) {
      track = { id: `TRK-${picture.tracks.length + 1}`, pos, affiliation: settled, confidence };
      picture.tracks.push(track);
    } else {
      track.confidence = 1 - (1 - track.confidence) * (1 - confidence);
      track.pos = pos;
      if (settled !== 'unknown') track.affiliation = settled;
    }
    const open = picture.decisions.some((d) => d.startsWith(track.id));
    if (track.affiliation === 'unknown' && !open && track.confidence >= 0.55) picture.decisions.push(`${track.id} unknown-contact`);
    picture.accepted++;
  }
}

interface ArgusTrack {
  hits: number;
  lat: number;
  lon: number;
  threat: boolean;
  classification: string;
}

let db: DB;
let app: FastifyInstance;
let mock: http.Server;
let base = '';
const keys: Record<string, string> = {};
const picture: Picture = { assets: [{ callsign: 'PLN-OD', pos: { x: 0, y: 0 } }], tracks: [], decisions: [], accepted: 0, rejected: [] };
const argus: ArgusTrack[] = [];
let mapPosts = 0;
let feedBodies: unknown[] = [];

const readBody = (req: http.IncomingMessage) => new Promise<string>((resolve, reject) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c as Buffer));
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

before(async () => {
  mock = http.createServer(async (req, res) => {
    const expected = req.url === '/api/argus/observations' ? ARGUS_TOKEN : TOKEN;
    if (req.headers.authorization !== `Bearer ${expected}`) {
      res.writeHead(401).end(JSON.stringify({ error: 'feed token required' }));
      return;
    }
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : null;
    const path = (req.url ?? '').split('?')[0];
    if (req.method !== 'POST') {
      res.writeHead(405).end(JSON.stringify({ error: 'method not allowed' }));
      return;
    }
    if (path === '/api/feeds/json') {
      const reports = body?.reports;
      if (!Array.isArray(reports)) {
        res.writeHead(400).end(JSON.stringify({ error: 'expected reports' }));
        return;
      }
      feedBodies.push(body);
      ingest(picture, reports);
      res.writeHead(202).end(JSON.stringify({ queued: reports.length }));
      return;
    }
    if (path === '/api/argus/observations') {
      const observations = body?.observations;
      if (!Array.isArray(observations)) {
        res.writeHead(400).end(JSON.stringify({ error: 'expected observations' }));
        return;
      }
      for (const obs of observations) {
        for (const key of ['detection_id', 'sensor', 'timestamp', 'lat', 'lon', 'alt_m', 'velocity_mps', 'heading_deg', 'raw_class', 'confidence']) {
          if (obs[key] === undefined) {
            res.writeHead(400).end(JSON.stringify({ error: `missing ${key}` }));
            return;
          }
        }
        if (obs.is_potential_threat !== false || obs.spectrum_anomaly !== false) {
          res.writeHead(400).end(JSON.stringify({ error: 'obstacle feed marked a threat' }));
          return;
        }
        const near = argus.find((t) => Math.abs(t.lat - obs.lat) < 1e-4 && Math.abs(t.lon - obs.lon) < 1e-4);
        if (near) near.hits++;
        else argus.push({ hits: 1, lat: obs.lat, lon: obs.lon, threat: false, classification: obs.raw_class });
      }
      const confirmed = argus.filter((t) => t.hits >= 2);
      res.writeHead(200).end(JSON.stringify({ track_count: confirmed.length, tracks: confirmed }));
      return;
    }
    if (path === '/api/feeds/map') {
      if (body?.schema !== 'infinitum.pollen.map-layer.v1') {
        res.writeHead(400).end(JSON.stringify({ error: 'not a map layer' }));
        return;
      }
      mapPosts++;
      res.writeHead(202).end(JSON.stringify({ stored: true }));
      return;
    }
    res.writeHead(404).end(JSON.stringify({ error: 'unknown feed endpoint' }));
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
  const port = (mock.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  db = openDb();
  app = buildApp(db, {
    odin: {
      feedUrl: `${base}/api/feeds/json`,
      feedToken: TOKEN,
      argusUrl: `${base}/api/argus/observations`,
      argusToken: ARGUS_TOKEN,
      mapUrl: `${base}/api/feeds/map`,
    },
  });
  tx(db, () => {
    keys.cmd = createApiKey(db, 'test', 'alpha', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
  });
});

after(async () => {
  await app.close();
  await new Promise<void>((resolve, reject) => mock.close((err) => err ? reject(err) : resolve()));
});

const ok = async (who: string, method: string, url: string, payload?: unknown) => {
  const res = await app.inject({
    method: method as 'GET', url, payload: payload as never, headers: { 'x-api-key': keys[who] },
  });
  assert.ok(res.statusCode < 300, `${method} ${url} -> ${res.statusCode} ${res.body}`);
  return res.json();
};

test('a lidar and sonar map publishes into the ODIN picture and ARGUS tracks', async () => {
  const st = await ok('cmd', 'POST', '/v1/stations', { callsign: 'FLOWER-OD', kind: 'fixed', lat: 38.9, lon: -77.2, bayCount: 2 });
  const aircraft = await ok('op', 'POST', '/v1/aircraft', { serial: 'PLN-OD', stationId: st.id, bay: 0 });
  const mission = await ok('op', 'POST', '/v1/missions', {
    name: 'odin bench', stationId: st.id,
    area: [[-77.205, 38.9], [-77.195, 38.9], [-77.195, 38.908], [-77.205, 38.908]],
    noGo: [], minAltM: 20, maxAltM: 80, maxDurationS: 600, cellSizeM: 200, requestedAircraft: 1,
  });
  const map = await ok('op', 'POST', '/v1/maps', {
    name: 'ao pad', stationId: st.id, missionId: mission.id,
    originLat: 38.9, originLon: -77.2, originAltM: 30, resolutionM: 0.5,
  });
  const points = [];
  for (let y = -0.5; y <= 0.5; y += 0.5) for (let z = -0.5; z <= 0.5; z += 0.5) points.push({ x: 4, y, z });
  await ok('op', 'POST', `/v1/maps/${map.id}/lidar`, {
    aircraftId: aircraft.id, sensorId: 'os1', vendor: 'cartesian', pose: { x: 0, y: 0, z: 0, yaw: 0 }, points,
  });
  await ok('op', 'POST', `/v1/maps/${map.id}/sonar`, {
    aircraftId: aircraft.id, arrayId: 'bow', pose: { x: 0, y: 0, z: 0, yaw: 0 },
    beams: [{ id: 'fwd', azimuthRad: 0, elevationRad: 0, maxRangeM: 10 }],
    returns: [{ beamId: 'fwd', rangeM: 4 }],
  });
  const first = await ok('op', 'POST', `/v1/maps/${map.id}/publish`);
  const second = await ok('op', 'POST', `/v1/maps/${map.id}/publish`);
  assert.equal(first.delivery, 'posted');
  assert.equal(second.delivery, 'posted');
  assert.equal(picture.rejected.length, 0, JSON.stringify(picture.rejected));
  assert.ok(picture.accepted >= 2);
  assert.notEqual(picture.assets[0].pos.x, 0);
  assert.equal(picture.decisions.length, 0);
  assert.ok(picture.tracks.every((t) => t.affiliation === 'neutral'));
  assert.ok(picture.tracks.length >= 1);
  const argusBody = second.results.find((r: { url: string }) => r.url.endsWith('/api/argus/observations')).body;
  assert.ok(argusBody.track_count >= 1);
  assert.ok(argusBody.tracks.every((t: { threat: boolean }) => t.threat === false));
  assert.equal(mapPosts, 2);
  assert.ok(feedBodies.every((b) => Array.isArray((b as { reports: unknown[] }).reports)));
  assert.ok(feedBodies.every((b) => !('schema' in (b as object))));
  assert.equal((await ok('op', 'GET', `/v1/missions/${mission.id}`)).status, 'draft');
  assert.equal((await ok('op', 'GET', `/v1/aircraft/${aircraft.id}`)).state, 'docked');
  const ledger = await ok('cmd', 'GET', '/v1/ledger?limit=1000');
  const types = ledger.map((e: { type: string }) => e.type);
  assert.ok(types.includes('map.published'));
  assert.ok(!types.some((t: string) => t === 'mission.approved' || t.includes('engagement')));
});
