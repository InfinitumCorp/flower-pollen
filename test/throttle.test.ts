import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { AuthThrottle } from '../src/throttle.ts';

describe('AuthThrottle', () => {
  const mk = () => {
    let t = 1_000_000;
    const clock = { now: () => t, advance: (ms: number) => { t += ms; } };
    const th = new AuthThrottle({ maxFailures: 3, windowMs: 1000, lockoutMs: 500, maxLockoutMs: 1500, maxTracked: 3 }, clock.now);
    return { th, clock };
  };

  test('locks out after maxFailures inside the window, then releases', () => {
    const { th, clock } = mk();
    assert.equal(th.fail('a'), 0);
    assert.equal(th.fail('a'), 0);
    assert.equal(th.retryAfterMs('a'), 0);
    assert.equal(th.fail('a'), 500);
    assert.equal(th.retryAfterMs('a'), 500);
    assert.equal(th.retryAfterMs('b'), 0, 'other clients unaffected');
    clock.advance(500);
    assert.equal(th.retryAfterMs('a'), 0);
  });

  test('failures spread beyond the window do not lock', () => {
    const { th, clock } = mk();
    th.fail('a'); th.fail('a');
    clock.advance(1000);
    assert.equal(th.fail('a'), 0, 'window reset');
    assert.equal(th.fail('a'), 0);
    assert.equal(th.fail('a'), 500);
  });

  test('repeat lockouts double and are capped', () => {
    const { th, clock } = mk();
    const lockOnce = () => { th.fail('a'); th.fail('a'); return th.fail('a'); };
    assert.equal(lockOnce(), 500);
    clock.advance(500);
    assert.equal(lockOnce(), 1000);
    clock.advance(1000);
    assert.equal(lockOnce(), 1500, 'capped at maxLockoutMs');
  });

  test('success clears history', () => {
    const { th } = mk();
    th.fail('a'); th.fail('a');
    th.succeed('a');
    assert.equal(th.fail('a'), 0);
    assert.equal(th.fail('a'), 0);
  });

  test('memory is bounded by maxTracked', () => {
    const { th } = mk();
    for (const c of ['a', 'b', 'c', 'd', 'e']) th.fail(c);
    assert.equal(th.size, 3);
  });

  test('eviction spares clients that are currently locked out', () => {
    const { th } = mk();
    for (let i = 0; i < 3; i++) th.fail('locked');
    assert.ok(th.retryAfterMs('locked') > 0);
    for (const c of ['b', 'c', 'd', 'e', 'f']) th.fail(c);
    assert.equal(th.size, 3);
    assert.ok(th.retryAfterMs('locked') > 0);
  });

  test('when every tracked client is locked out, the oldest is evicted and size stays bounded', () => {
    const { th } = mk();
    for (const c of ['a', 'b', 'c']) for (let i = 0; i < 3; i++) th.fail(c);
    assert.equal(th.size, 3);
    th.fail('d');
    assert.equal(th.size, 3);
    assert.equal(th.retryAfterMs('a'), 0, 'oldest locked client was evicted');
    assert.ok(th.retryAfterMs('b') > 0);
    assert.ok(th.retryAfterMs('c') > 0);
  });

  test('a client whose lockout expired becomes evictable again', () => {
    const { th, clock } = mk();
    for (let i = 0; i < 3; i++) th.fail('old');
    for (const c of ['b', 'c']) for (let i = 0; i < 3; i++) th.fail(c);
    clock.advance(500); // all three lockouts end
    th.fail('x');
    assert.equal(th.size, 3);
    assert.equal(th.retryAfterMs('old'), 0);
  });

  test('rejects nonsense options', () => {
    assert.throws(() => new AuthThrottle({ maxFailures: 0 }), RangeError);
    assert.throws(() => new AuthThrottle({ windowMs: Number.NaN }), RangeError);
  });
});

describe('API auth throttling', () => {
  const setup = (throttle: ConstructorParameters<typeof AuthThrottle>[0] | false = { maxFailures: 3 }) => {
    const db = openDb();
    const good = tx(db, () => createApiKey(db, 't', 'alpha', 'commander').key);
    const app = buildApp(db, { authThrottle: throttle === false ? false : new AuthThrottle(throttle) });
    const get = (key?: string, ip = '10.0.0.1') => app.inject({
      method: 'GET', url: '/v1/stations', remoteAddress: ip, headers: key === undefined ? {} : { 'x-api-key': key },
    });
    return { app, good, get };
  };

  test('bad keys get 401 until the limit, then 429 with Retry-After, even for a valid key', async () => {
    const { app, good, get } = setup();
    try {
      for (let i = 0; i < 3; i++) assert.equal((await get('fp_nope')).statusCode, 401);
      const locked = await get('fp_nope');
      assert.equal(locked.statusCode, 429);
      assert.equal(locked.json().error, 'too_many_requests');
      assert.ok(Number(locked.headers['retry-after']) >= 1);
      assert.equal((await get(good)).statusCode, 429, 'lockout applies to every key from that client');
      assert.equal((await get(good, '10.0.0.2')).statusCode, 200, 'other clients unaffected');
      assert.equal((await get(undefined)).statusCode, 401, 'keyless requests are not throttled, just unauthenticated');
    } finally {
      await app.close();
    }
  });

  test('a valid key resets the failure count', async () => {
    const { app, good, get } = setup();
    try {
      await get('fp_nope'); await get('fp_nope');
      assert.equal((await get(good)).statusCode, 200);
      await get('fp_nope'); await get('fp_nope');
      assert.equal((await get(good)).statusCode, 200, 'still not locked');
    } finally {
      await app.close();
    }
  });

  test('X-Forwarded-For cannot dodge the lockout', async () => {
    const { app, get } = setup();
    try {
      for (let i = 0; i < 3; i++) await get('fp_nope');
      const res = await app.inject({
        method: 'GET', url: '/v1/stations', remoteAddress: '10.0.0.1',
        headers: { 'x-api-key': 'fp_nope', 'x-forwarded-for': '203.0.113.9' },
      });
      assert.equal(res.statusCode, 429);
    } finally {
      await app.close();
    }
  });

  test('authThrottle: false disables it', async () => {
    const { app, get } = setup(false);
    try {
      for (let i = 0; i < 10; i++) assert.equal((await get('fp_nope')).statusCode, 401);
    } finally {
      await app.close();
    }
  });
});
