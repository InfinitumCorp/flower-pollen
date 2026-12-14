import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';

let app: FastifyInstance;
let first: { id: string; key: string };

const call = (key: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, payload, headers: { 'x-api-key': key } });

before(() => {
  const db = openDb();
  app = buildApp(db, { odin: {} });
  first = tx(db, () => createApiKey(db, 'test', 'alpha', 'commander'));
});
after(() => app.close());

test('the last active commander key cannot be revoked', async () => {
  // Another role does not count: only a commander can create keys.
  await call(first.key, 'POST', '/v1/keys', { name: 'oscar', role: 'operator' });
  const res = await call(first.key, 'DELETE', `/v1/keys/${first.id}`);
  assert.equal(res.statusCode, 409);
  assert.equal((await call(first.key, 'GET', '/v1/keys')).statusCode, 200);
});

test('a commander key can be revoked once another one is active, and rotation still works', async () => {
  const second = (await call(first.key, 'POST', '/v1/keys', { name: 'bravo', role: 'commander' })).json();
  assert.equal((await call(second.key, 'DELETE', `/v1/keys/${first.id}`)).statusCode, 204);
  assert.equal((await call(first.key, 'GET', '/v1/keys')).statusCode, 401);
  // The revoked key does not count towards the remaining commanders.
  assert.equal((await call(second.key, 'DELETE', `/v1/keys/${second.id}`)).statusCode, 409);
  const rotated = await call(second.key, 'POST', '/v1/me/rotate');
  assert.equal(rotated.statusCode, 200);
  assert.equal((await call(rotated.json().key, 'GET', '/v1/keys')).statusCode, 200);
});
