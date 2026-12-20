import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { acknowledgeAlert, listAlerts, raiseAlert } from '../src/domain/fleet.ts';

test('alerts: raise, list open, acknowledge once, reject repeat and unknown ids', () => {
  const db = openDb();
  raiseAlert(db, { kind: 'k1', severity: 'warning', detail: 'first' });
  raiseAlert(db, { kind: 'k2', severity: 'critical', detail: 'second' });
  const open = listAlerts(db, true);
  assert.deepEqual(open.map((a) => a.kind), ['k2', 'k1'], 'newest first');

  acknowledgeAlert(db, 'op', Number(open[0].id));
  assert.deepEqual(listAlerts(db, true).map((a) => a.kind), ['k1']);
  const all = listAlerts(db, false);
  assert.equal(all.length, 2);
  assert.equal(all[0].acknowledgedBy, 'op');

  assert.throws(() => acknowledgeAlert(db, 'op', Number(open[0].id)), /open alert/);
  assert.throws(() => acknowledgeAlert(db, 'op', 9999), /open alert/);
  assert.throws(() => acknowledgeAlert(db, 'op', Number.NaN));
});

test('raiseAlert rejects an unknown severity via the schema constraint', () => {
  const db = openDb();
  assert.throws(() => raiseAlert(db, { kind: 'k', severity: 'bogus' as 'info', detail: 'x' }), /severity must be/);
  assert.throws(() => raiseAlert(db, { kind: ' ', severity: 'info', detail: 'x' }), /kind must be/);
  assert.throws(() => raiseAlert(db, { kind: 'k', severity: 'info', detail: undefined as unknown as string }), /detail must be/);
  assert.equal(listAlerts(db, false).length, 0);
});
