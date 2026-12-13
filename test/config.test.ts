// Numeric environment settings: defaults, bounds, garbage rejected, and the server refuses to start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, SETTINGS, authThrottleFromConfig, intEnv, loadNumericConfig } from '../src/config.ts';
import { AuthThrottle, DEFAULT_THROTTLE } from '../src/throttle.ts';

test('defaults apply when unset or blank', () => {
  const cfg = loadNumericConfig({ PORT: '', FP_SWEEP_MS: '   ' });
  assert.deepEqual(cfg, {
    PORT: 8080,
    FP_SWEEP_MS: 5000,
    FP_CHECKPOINT_MS: 30000,
    FP_PX4_POLL_MS: 500,
    FP_TELEMETRY_RETENTION_DAYS: 30,
    FP_AUTH_MAX_FAILURES: 20,
    FP_AUTH_WINDOW_MS: 60_000,
    FP_AUTH_LOCKOUT_MS: 60_000,
    FP_AUTH_MAX_LOCKOUT_MS: 3_600_000,
  });
});

test('valid values are parsed', () => {
  const cfg = loadNumericConfig({ PORT: '9000', FP_TELEMETRY_RETENTION_DAYS: ' 7 ', FP_SWEEP_MS: '250' });
  assert.equal(cfg.PORT, 9000);
  assert.equal(cfg.FP_TELEMETRY_RETENTION_DAYS, 7);
  assert.equal(cfg.FP_SWEEP_MS, 250);
});

test('garbage, fractions, negatives and hex are rejected', () => {
  for (const bad of ['abc', '30d', '1.5', '-1', '0x10', '1e3', 'NaN', 'Infinity']) {
    assert.throws(() => intEnv({ X: bad }, 'X', SETTINGS.FP_SWEEP_MS), ConfigError, bad);
  }
});

test('out-of-range values are rejected', () => {
  assert.throws(() => loadNumericConfig({ FP_TELEMETRY_RETENTION_DAYS: '0' }), /FP_TELEMETRY_RETENTION_DAYS/);
  assert.throws(() => loadNumericConfig({ PORT: '70000' }), /PORT must be between 0 and 65535/);
  assert.throws(() => loadNumericConfig({ FP_SWEEP_MS: '5' }), /FP_SWEEP_MS/);
  assert.throws(() => loadNumericConfig({ FP_SWEEP_MS: '3000000000' }), /FP_SWEEP_MS/);
  assert.throws(() => loadNumericConfig({ FP_PX4_POLL_MS: '99999999999999999999' }), /FP_PX4_POLL_MS/);
});

test('every problem is reported at once', () => {
  try {
    loadNumericConfig({ PORT: 'x', FP_SWEEP_MS: 'y' });
    assert.fail('expected ConfigError');
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    assert.match(err.message, /PORT/);
    assert.match(err.message, /FP_SWEEP_MS/);
  }
});

test('server exits with a clear message before creating the database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-config-'));
  try {
    const dbPath = join(dir, 'db', 'fp.db');
    const r = spawnSync(process.execPath, ['src/server.ts'], {
      env: {
        PATH: process.env.PATH,
        FP_DB_PATH: dbPath,
        FP_SIGNING_KEY_PATH: join(dir, 'key.pem'),
        FP_TELEMETRY_RETENTION_DAYS: 'thirty',
      },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /\[config\] invalid configuration/);
    assert.match(r.stderr, /FP_TELEMETRY_RETENTION_DAYS must be a whole number/);
    assert.equal(existsSync(dbPath), false);
    assert.equal(existsSync(join(dir, 'key.pem')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth throttle settings default to the built-in throttle', () => {
  const opts = authThrottleFromConfig(loadNumericConfig({}));
  assert.ok(opts);
  assert.equal(opts.maxFailures, DEFAULT_THROTTLE.maxFailures);
  assert.equal(opts.windowMs, DEFAULT_THROTTLE.windowMs);
  assert.equal(opts.lockoutMs, DEFAULT_THROTTLE.lockoutMs);
  assert.equal(opts.maxLockoutMs, DEFAULT_THROTTLE.maxLockoutMs);
});

test('auth throttle settings are applied and FP_AUTH_MAX_FAILURES=0 disables it', () => {
  const opts = authThrottleFromConfig(loadNumericConfig({
    FP_AUTH_MAX_FAILURES: '3', FP_AUTH_WINDOW_MS: '5000', FP_AUTH_LOCKOUT_MS: '2000', FP_AUTH_MAX_LOCKOUT_MS: '8000',
  }));
  assert.deepEqual(opts, { maxFailures: 3, windowMs: 5000, lockoutMs: 2000, maxLockoutMs: 8000 });
  let now = 0;
  const t = new AuthThrottle(opts || {}, () => now);
  assert.equal(t.fail('c'), 0);
  assert.equal(t.fail('c'), 0);
  assert.equal(t.fail('c'), 2000);
  now = 2000;
  for (let i = 0; i < 3; i++) t.fail('c');
  assert.equal(t.retryAfterMs('c'), 4000);
  assert.equal(authThrottleFromConfig(loadNumericConfig({ FP_AUTH_MAX_FAILURES: '0' })), false);
});

test('bad auth throttle settings are rejected', () => {
  assert.throws(() => loadNumericConfig({ FP_AUTH_MAX_FAILURES: '-1' }), /FP_AUTH_MAX_FAILURES/);
  assert.throws(() => loadNumericConfig({ FP_AUTH_WINDOW_MS: '10' }), /FP_AUTH_WINDOW_MS must be between 1000/);
  assert.throws(() => loadNumericConfig({ FP_AUTH_LOCKOUT_MS: '7200000' }),
    /FP_AUTH_MAX_LOCKOUT_MS \(3600000\) must be at least FP_AUTH_LOCKOUT_MS \(7200000\)/);
});
