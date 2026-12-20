import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, tx } from '../src/db.ts';
import { record } from '../src/ledger.ts';
import { subscribe, type LedgerEvent } from '../src/events.ts';

const collect = () => {
  const seen: LedgerEvent[] = [];
  const off = subscribe((e) => seen.push(e));
  return { seen, off };
};

test('events from a rolled-back transaction are never published', () => {
  const db = openDb();
  const { seen, off } = collect();
  try {
    assert.throws(() => tx(db, () => { record(db, 'a', 'x.rolled_back', {}); throw new Error('boom'); }), /boom/);
    assert.equal(seen.length, 0);
    tx(db, () => { record(db, 'a', 'x.kept', {}); });
    assert.deepEqual(seen.map((e) => e.type), ['x.kept'], 'discarded batch must not leak into the next commit');
  } finally {
    off();
  }
});

test('a throwing subscriber does not break the write path or other subscribers', () => {
  const db = openDb();
  const offBad = subscribe(() => { throw new Error('bad subscriber'); });
  const { seen, off } = collect();
  try {
    tx(db, () => { record(db, 'a', 'x.one', {}); record(db, 'a', 'x.two', {}); });
    assert.deepEqual(seen.map((e) => e.type), ['x.one', 'x.two']);
  } finally {
    offBad();
    off();
  }
});

test('nested tx publishes only once the outer transaction commits', () => {
  const db = openDb();
  const { seen, off } = collect();
  try {
    tx(db, () => {
      tx(db, () => { record(db, 'a', 'x.inner', {}); });
      assert.equal(seen.length, 0);
    });
    assert.equal(seen.length, 1);
  } finally {
    off();
  }
});

test('unsubscribing stops delivery, is idempotent and leaves other subscribers intact', () => {
  const db = openDb();
  const a = collect();
  const b = collect();
  try {
    record(db, 'a', 'x.first', {});
    a.off();
    a.off(); // harmless twice
    record(db, 'a', 'x.second', {});
    assert.deepEqual(a.seen.map((e) => e.type), ['x.first']);
    assert.deepEqual(b.seen.map((e) => e.type), ['x.first', 'x.second']);
  } finally {
    a.off();
    b.off();
  }
});
