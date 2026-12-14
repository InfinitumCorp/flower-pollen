import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { openDb, closeDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';

// An open event stream must not hold up shutdown: server.ts reseals the database only after app.close().
test('app.close() ends open /v1/events streams and returns', async () => {
  const db = openDb(':memory:');
  const { key } = tx(db, () => createApiKey(db, 'test', 'c', 'commander'));
  const app = buildApp(db);
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  const client = new AbortController();
  try {
    const res = await fetch(`${base}/v1/events`, { headers: { 'x-api-key': key }, signal: client.signal });
    assert.equal(res.status, 200);
    const body = res.text(); // resolves only when the server ends the stream

    const closed = app.close().then(() => 'closed');
    assert.equal(await Promise.race([closed, sleep(3000, 'hung', { ref: false })]), 'closed');
    assert.match(await body, /: connected/);
  } finally {
    client.abort();
    await app.close();
    closeDb(db);
  }
});
