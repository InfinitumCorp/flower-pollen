// Per-client backoff for failed API-key attempts. Keys are 192-bit random so online guessing is
// not a realistic attack, but an unthrottled endpoint still lets a client hammer the database with
// lookups and makes credential-stuffing with leaked keys cheap. After `maxFailures` bad keys inside
// `windowMs`, the client is locked out; each further lockout doubles, up to `maxLockoutMs`.
//
// The client id is the socket address (Fastify `req.ip` with trustProxy off), so it cannot be
// spoofed with X-Forwarded-For. Memory is bounded: at most `maxTracked` clients are kept, oldest
// evicted first.

export interface ThrottleOptions {
  maxFailures: number;
  windowMs: number;
  lockoutMs: number;
  maxLockoutMs: number;
  maxTracked: number;
}

export const DEFAULT_THROTTLE: ThrottleOptions = {
  maxFailures: 20,
  windowMs: 60_000,
  lockoutMs: 60_000,
  maxLockoutMs: 60 * 60_000,
  maxTracked: 10_000,
};

interface Entry {
  failures: number;
  windowStart: number;
  lockedUntil: number;
  lockouts: number;
}

export class AuthThrottle {
  readonly opts: ThrottleOptions;
  private readonly entries = new Map<string, Entry>();
  private readonly clock: () => number;

  constructor(opts: Partial<ThrottleOptions> = {}, clock: () => number = Date.now) {
    this.opts = { ...DEFAULT_THROTTLE, ...opts };
    for (const [k, v] of Object.entries(this.opts)) {
      if (!Number.isFinite(v) || v < 1) throw new RangeError(`throttle ${k} must be a positive number`);
    }
    this.clock = clock;
  }

  /** Milliseconds the client must still wait, or 0 if it may try a key. */
  retryAfterMs(client: string): number {
    const e = this.entries.get(client);
    if (!e) return 0;
    return Math.max(0, e.lockedUntil - this.clock());
  }

  /** Records a bad key. Returns the lockout in ms if this failure triggered one, else 0. */
  fail(client: string): number {
    const t = this.clock();
    let e = this.entries.get(client);
    if (e) {
      this.entries.delete(client); // re-insert below to keep Map order = recency
    } else {
      e = { failures: 0, windowStart: t, lockedUntil: 0, lockouts: 0 };
      if (this.entries.size >= this.opts.maxTracked) {
        // Prefer evicting a client that is not currently locked out, so an attacker cannot shed
        // an active lockout by flooding the table with fresh client ids.
        let victim: string | undefined;
        for (const [k, v] of this.entries) {
          if (victim === undefined) victim = k;
          if (v.lockedUntil <= t) { victim = k; break; }
        }
        if (victim !== undefined) this.entries.delete(victim);
      }
    }
    if (t - e.windowStart >= this.opts.windowMs) {
      e.failures = 0;
      e.windowStart = t;
    }
    e.failures++;
    let locked = 0;
    if (e.failures >= this.opts.maxFailures) {
      locked = Math.min(this.opts.lockoutMs * 2 ** e.lockouts, this.opts.maxLockoutMs);
      e.lockedUntil = t + locked;
      e.lockouts++;
      e.failures = 0;
      e.windowStart = t;
    }
    this.entries.set(client, e);
    return locked;
  }

  /** A valid key clears the client's history. */
  succeed(client: string): void {
    this.entries.delete(client);
  }

  get size(): number {
    return this.entries.size;
  }
}
