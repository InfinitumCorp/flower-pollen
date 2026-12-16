import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { postDocument, publishBundle } from '../src/mapping/publish.ts';

const FP = fileURLToPath(new URL('../integrations/openclaw/flower-pollen/fp.mjs', import.meta.url));

const listen = (s: Server) => new Promise<string>((resolve) => {
  s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
});

/** A peer that redirects everything to a second origin, which records what reaches it. */
async function redirecting(status: number) {
  const seen: { method?: string; key?: string | string[] }[] = [];
  const other = createServer((req, res) => {
    seen.push({ method: req.method, key: req.headers['x-api-key'] });
    res.end('{}');
  });
  const otherUrl = await listen(other);
  const peer = createServer((req, res) => {
    req.resume();
    res.writeHead(status, { location: `${otherUrl}/elsewhere` }).end();
  });
  const url = await listen(peer);
  const close = () => {
    for (const s of [peer, other]) {
      s.closeAllConnections();
      s.close();
    }
  };
  return { url, seen, close };
}

// A followed 302 turns the POST into a GET, so a 200 from a login page would read as delivered.
for (const status of [302, 307]) {
  test(`publish: a ${status} from a peer is a failed delivery and is not followed`, async () => {
    const r = await redirecting(status);
    try {
      assert.deepEqual(await postDocument(`${r.url}/feeds`, 'token', { reports: [] }), { delivery: 'failed', status });
      const bundle = await publishBundle({ feedUrl: `${r.url}/feeds` }, { reports: [], argusObservations: [], mapLayer: {} });
      assert.equal(bundle.delivery, 'failed');
      assert.equal(r.seen.length, 0);
    } finally {
      r.close();
    }
  });
}

// fetch keeps custom headers across origins, so following a redirect would hand the API key to the target.
for (const command of ['whoami', 'events']) {
  test(`openclaw client: ${command} does not send the API key to a redirect target`, async () => {
    const r = await redirecting(307);
    try {
      const run = promisify(execFile)(process.execPath, [FP, command, '--seconds', '2'],
        { env: { ...process.env, FP_URL: r.url, FP_API_KEY: 'fp_test_key' } });
      await assert.rejects(run, (e: Error & { stderr: string }) => {
        assert.match(e.stderr, /redirect/);
        assert.doesNotMatch(e.stderr, /fp_test_key/);
        return true;
      });
      assert.equal(r.seen.length, 0);
    } finally {
      r.close();
    }
  });
}
