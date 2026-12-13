import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';

let app: FastifyInstance;
let key = '';

before(async () => {
  const db = openDb();
  app = buildApp(db, { odin: {}, authThrottle: false });
  tx(db, () => { key = createApiKey(db, 'test', 'alpha', 'commander').key; });
  await app.listen({ port: 0, host: '127.0.0.1' });
});
after(() => app.close());

/** Declares a large body but sends none of it, so only a check that runs before parsing can answer. */
const headersOnly = (headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
  const req = request({
    host: '127.0.0.1', port: (app.server.address() as AddressInfo).port, method: 'POST', path: '/v1/telemetry',
    headers: { 'content-type': 'application/json', 'content-length': String(4 * 1024 * 1024), ...headers },
  }, (res) => { resolve(res.statusCode!); req.destroy(); });
  req.on('error', reject);
  req.setTimeout(2000, () => req.destroy(new Error('no response before the body was sent')));
  req.flushHeaders();
});

test('callers without a valid key are refused before the body is read', async () => {
  assert.equal(await headersOnly({}), 401);
  assert.equal(await headersOnly({ 'x-api-key': 'fp_nope' }), 401);
});

test('a bad body from an unauthenticated caller is a 401, not a parse or size error', async () => {
  const post = (payload: string, headers: Record<string, string> = {}) => app.inject({
    method: 'POST', url: '/v1/missions', headers: { 'content-type': 'application/json', ...headers }, payload,
  });
  assert.equal((await post('{not json')).statusCode, 401);
  assert.equal((await post(' '.repeat(4 * 1024 * 1024 + 1))).statusCode, 401);
  assert.equal((await post('{not json', { 'x-api-key': key })).statusCode, 400);
});

test('health stays public and unknown paths stay 404', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/nope' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/%761/stations' })).statusCode, 401);
});
