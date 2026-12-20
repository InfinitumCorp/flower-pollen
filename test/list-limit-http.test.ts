import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { loadOrCreateSigner } from '../src/commands.ts';

let app: FastifyInstance;
let key = '';

before(() => {
  const db = openDb();
  app = buildApp(db, { signer: loadOrCreateSigner(), odin: {} });
  tx(db, () => { key = createApiKey(db, 'test', 'alpha', 'commander').key; });
});
after(() => app.close());

const get = (url: string) => app.inject({ method: 'GET', url, headers: { 'x-api-key': key } });

test('ledger list rejects non-positive, oversized and non-numeric limits', async () => {
  for (const limit of ['-1', '0', '1001', 'abc', '1.5']) {
    const res = await get(`/v1/ledger?limit=${limit}`);
    assert.ok(res.statusCode >= 400 && res.statusCode < 500, `limit=${limit} -> ${res.statusCode}`);
  }
  assert.equal((await get('/v1/ledger?limit=1')).statusCode, 200);
});
