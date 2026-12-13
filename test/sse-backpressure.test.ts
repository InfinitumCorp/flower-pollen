import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, closeDb, tx, type DB } from '../src/db.ts';
import { buildApp, type AppOptions } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import * as ledger from '../src/ledger.ts';

const CAP = 16 * 1024;
const EVENTS = 100;

async function setup(opts: AppOptions) {
  const db = openDb(':memory:');
  const { key } = tx(db, () => createApiKey(db, 'test', 'c', 'commander'));
  const app = buildApp(db, opts);
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  return { db, app, base, key };
}

/** 100 events of about 2 KB each, published in one burst when the transaction commits. */
const burst = (db: DB) =>
  tx(db, () => {
    for (let i = 0; i < EVENTS; i++) ledger.record(db, 'test', 'test.burst', { i, pad: 'x'.repeat(2000) });
  });

const seqs = (text: string) => [...text.matchAll(/id: (\d+)\nevent: test\.burst\n/g)].map((m) => Number(m[1]));

test('a live stream that exceeds the buffer cap is dropped', async () => {
  const { db, app, base, key } = await setup({ sseMaxBufferedBytes: CAP });
  const client = new AbortController();
  try {
    const signal = AbortSignal.any([client.signal, AbortSignal.timeout(3000)]);
    const res = await fetch(`${base}/v1/events`, { headers: { 'x-api-key': key }, signal });
    const reader = res.body!.getReader();
    await reader.read(); // ': connected'
    burst(db);
    let text = '';
    const dec = new TextDecoder();
    try {
      for (let r = await reader.read(); !r.done; r = await reader.read()) text += dec.decode(r.value, { stream: true });
    } catch (e) {
      assert.notEqual((e as Error).name, 'TimeoutError', 'the server kept the slow stream open');
    }
    assert.ok(seqs(text).length < EVENTS, `got all ${seqs(text).length} events`);
  } finally {
    client.abort();
    await app.close();
    closeDb(db);
  }
});

test('a replay larger than the buffer cap arrives in resumable batches without gaps', async () => {
  const { db, app, base, key } = await setup({ sseMaxBufferedBytes: CAP });
  const client = new AbortController();
  try {
    burst(db);
    const got: number[] = [];
    let last = 1; // the api_key.created entry
    let batches = 0;
    while (got.length < EVENTS && batches < EVENTS) {
      const res = await fetch(`${base}/v1/events`, {
        headers: { 'x-api-key': key, 'last-event-id': String(last) },
        signal: client.signal,
      });
      batches++;
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let text = '';
      // The last batch stays open for live events, so stop once it holds the newest one.
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        text += dec.decode(r.value, { stream: true });
        if (text.includes(`id: ${EVENTS + 1}\n`) && text.endsWith('\n\n')) break;
      }
      await reader.cancel();
      got.push(...seqs(text));
      last = got.at(-1)!;
    }
    assert.ok(batches > 1, 'expected the replay to be split');
    assert.deepEqual(got, Array.from({ length: EVENTS }, (_, i) => i + 2));
  } finally {
    client.abort();
    await app.close();
    closeDb(db);
  }
});
