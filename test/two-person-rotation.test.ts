import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';

let app: FastifyInstance;
let author: string;
let other: string;
let stationId: string;

const post = (key: string, url: string, payload?: object) =>
  app.inject({ method: 'POST', url, payload, headers: { 'x-api-key': key } });

before(async () => {
  const db = openDb();
  app = buildApp(db, { odin: {} });
  author = tx(db, () => createApiKey(db, 'test', 'alpha', 'commander')).key;
  other = tx(db, () => createApiKey(db, 'test', 'bravo', 'commander')).key;
  const station = await post(author, '/v1/stations', { callsign: 'F-1', kind: 'fixed', lat: 55.75, lon: 37.62, bayCount: 4 });
  stationId = station.json().id;
});
after(() => app.close());

test('rotating a key does not let a commander approve their own mission', async () => {
  const mission = await post(author, '/v1/missions', {
    name: 'survey', stationId, area: [[37.61, 55.74], [37.63, 55.74], [37.63, 55.76], [37.61, 55.76]],
    minAltM: 30, maxAltM: 120, maxDurationS: 600, cellSizeM: 200, requestedAircraft: 1,
  });
  assert.equal(mission.statusCode, 201);
  const url = `/v1/missions/${mission.json().id}`;
  assert.equal((await post(author, `${url}/submit`)).statusCode, 200);

  // Twice, so the whole rotation chain is followed and not only the last step.
  let key = author;
  for (let i = 0; i < 2; i++) {
    key = (await post(key, '/v1/me/rotate')).json().key;
    assert.equal((await post(key, `${url}/approve`)).statusCode, 403);
  }

  // A different commander can still approve, also after rotating their own key.
  const rotatedOther = (await post(other, '/v1/me/rotate')).json().key;
  assert.equal((await post(rotatedOther, `${url}/approve`)).statusCode, 200);
});
