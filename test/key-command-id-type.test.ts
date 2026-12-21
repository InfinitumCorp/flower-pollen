import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { revokeApiKey, rotateApiKey } from '../src/auth.ts';
import { ackCommand, listCommands } from '../src/commands.ts';

test('non-string key and command ids are reported as not found, not a raw driver error', () => {
  const db = openDb();
  for (const bad of [undefined, null, 7, {}, []] as unknown as string[]) {
    assert.throws(() => revokeApiKey(db, 'a', bad), /key not found/);
    assert.throws(() => rotateApiKey(db, 'a', bad), /key not found/);
    assert.throws(() => ackCommand(db, 'a', 's1', bad, 'executed'), /command/i);
  }
});

test('listCommands returns an empty page for a non-string station id', () => {
  const db = openDb();
  for (const bad of [undefined, null, 7, {}, []] as unknown as string[]) assert.deepEqual(listCommands(db, bad), []);
});
