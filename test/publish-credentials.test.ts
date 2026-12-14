import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { publishBundle } from '../src/mapping/publish.ts';

// The ODIN feed token lets its holder write to the command picture. Only ODIN URLs may receive it.
test('publish: each target gets only its own credential', async () => {
  const seen = new Map<string, string | undefined>();
  const server = createServer((req, res) => {
    seen.set(req.url ?? '', req.headers.authorization);
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bundle = { reports: [], argusObservations: [], mapLayer: {} };
  const target = { feedUrl: `${base}/feeds`, feedToken: 'odin-token', argusUrl: `${base}/observe`, mapUrl: `${base}/map` };
  try {
    await publishBundle(target, bundle);
    assert.equal(seen.get('/feeds'), 'Bearer odin-token');
    assert.equal(seen.get('/map'), 'Bearer odin-token');
    assert.equal(seen.get('/observe'), undefined);

    await publishBundle({ ...target, argusToken: 'argus-token' }, bundle);
    assert.equal(seen.get('/observe'), 'Bearer argus-token');
    assert.equal(seen.get('/feeds'), 'Bearer odin-token');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
