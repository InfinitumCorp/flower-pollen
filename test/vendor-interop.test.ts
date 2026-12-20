import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, tx, type DB } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { MCAP_MAGIC, MCAP_OP, readMcapRecords, writeMcap } from '../src/mapping/mcap.ts';

test('MCAP magic and a JSON message round-trip', () => {
  const file = writeMcap({ topic: 'pollen/feeds', json: '{"advisoryOnly":true}', logTimeNs: 1n });
  assert.ok(file.subarray(0, 8).equals(MCAP_MAGIC));
  assert.ok(file.subarray(file.length - 8).equals(MCAP_MAGIC));
  const records = readMcapRecords(file);
  assert.deepEqual(records.map((r) => r.opcode), [MCAP_OP.HEADER, MCAP_OP.SCHEMA, MCAP_OP.CHANNEL, MCAP_OP.MESSAGE, MCAP_OP.FOOTER]);
  const message = records.find((r) => r.opcode === MCAP_OP.MESSAGE)!;
  assert.match(message.data.toString('utf8'), /advisoryOnly":true/);
});

test('Conjure definition is observe-only', () => {
  const yml = readFileSync(new URL('../integrations/conjure/flower-pollen.yml', import.meta.url), 'utf8');
  const body = yml.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
  assert.match(body, /FlowerPollenMapService/);
  assert.match(body, /GET \/maps\/\{id\}\/feeds/);
  assert.doesNotMatch(body, /^\s+http: (?!GET )/m);
  assert.doesNotMatch(body, /approve|launch|engagement/i);
});

test('map mcap download is a local log and does not approve a mission', async () => {
  const db: DB = openDb();
  const app = buildApp(db, { odin: {} });
  const key = tx(db, () => createApiKey(db, 't', 'alpha', 'commander').key);
  const call = async (method: string, url: string, payload?: unknown) => {
    const res = await app.inject({ method: method as 'GET', url, payload: payload as never, headers: { 'x-api-key': key } });
    assert.ok(res.statusCode < 300, `${method} ${url} ${res.statusCode} ${res.body}`);
    return res;
  };
  const st = (await call('POST', '/v1/stations', { callsign: 'FLOWER-MC', kind: 'fixed', lat: 0, lon: 0, bayCount: 1 })).json();
  const map = (await call('POST', '/v1/maps', { name: 'log', stationId: st.id, originLat: 0, originLon: 0, originAltM: 0, resolutionM: 0.5 })).json();
  const bin = await call('GET', `/v1/maps/${map.id}/mcap`);
  const records = readMcapRecords(bin.rawPayload);
  const message = records.find((r) => r.opcode === MCAP_OP.MESSAGE)!;
  const body = JSON.parse(message.data.subarray(2 + 4 + 8 + 8).toString('utf8'));
  assert.equal(body.advisoryOnly, true);
  assert.ok(Array.isArray(body.reports));
  await app.close();
});

test('readMcapRecords rejects files too short to hold both magics with RangeError', () => {
  for (const bad of [Buffer.alloc(0), Buffer.from(MCAP_MAGIC), Buffer.concat([MCAP_MAGIC, MCAP_MAGIC.subarray(0, 4)])]) {
    assert.throws(() => readMcapRecords(bad), RangeError);
  }
  assert.deepEqual(readMcapRecords(Buffer.concat([MCAP_MAGIC, MCAP_MAGIC])), []);
});

test('readMcapRecords rejects bad magic, overrunning records and trailing bytes', () => {
  const good = writeMcap({ topic: 't', json: '{}', logTimeNs: 1n });
  const badHead = Buffer.from(good);
  badHead[0] ^= 0xff;
  assert.throws(() => readMcapRecords(badHead), /magic missing/);
  const badTail = Buffer.from(good);
  badTail[badTail.length - 1] ^= 0xff;
  assert.throws(() => readMcapRecords(badTail), /magic missing/);
  const body = good.subarray(8, good.length - 8);
  const trailing = Buffer.concat([MCAP_MAGIC, body, Buffer.from([1, 2, 3]), MCAP_MAGIC]);
  assert.throws(() => readMcapRecords(trailing), /trailing bytes/);
  const huge = Buffer.alloc(9);
  huge[0] = MCAP_OP.MESSAGE;
  huge.writeBigUInt64LE(0xffffffffffffffffn, 1);
  assert.throws(() => readMcapRecords(Buffer.concat([MCAP_MAGIC, huge, MCAP_MAGIC])), /overruns/);
});
