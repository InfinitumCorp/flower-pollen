import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { publishBundle } from '../src/mapping/publish.ts';

const listen = (s: Server) => new Promise<string>((resolve) => {
  s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
});

// A later POST that fails while an earlier one is still pending must not become an unhandled
// rejection: Node exits on those, which would take the whole backend down mid-flight.
test('publish: ARGUS unreachable while ODIN is slow is reported, not thrown', async () => {
  const slow = createServer((_req, res) => { setTimeout(() => res.end('{}'), 300); });
  const closed = createServer();
  const base = await listen(slow);
  const dead = await listen(closed);
  await new Promise((resolve) => closed.close(resolve));
  try {
    const out = await publishBundle(
      { feedUrl: `${base}/feeds`, argusUrl: `${dead}/observe` },
      { reports: [], argusObservations: [], mapLayer: {} },
    );
    assert.equal(out.delivery, 'failed');
    assert.deepEqual(out.results.map((r) => r.status), [200, 0]);
  } finally {
    slow.closeAllConnections();
    slow.close();
  }
});
