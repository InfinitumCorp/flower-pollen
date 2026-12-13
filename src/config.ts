// Strict parsing for numeric environment settings. A typo must stop startup, not silently become
// NaN: setInterval(fn, NaN) fires every millisecond, and a NaN or zero retention would turn the
// telemetry prune into "delete everything".

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface IntSetting {
  default: number;
  min: number;
  max: number;
}

export function intEnv(env: NodeJS.ProcessEnv, name: string, s: IntSetting): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return s.default;
  const v = raw.trim();
  if (!/^\d+$/.test(v)) throw new ConfigError(`${name} must be a whole number, got ${JSON.stringify(raw)}`);
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < s.min || n > s.max) {
    throw new ConfigError(`${name} must be between ${s.min} and ${s.max}, got ${v}`);
  }
  return n;
}

// Node timers overflow above 2^31-1 ms and then fire after 1 ms.
const MAX_TIMER_MS = 2_147_483_647;

export const SETTINGS = {
  PORT: { default: 8080, min: 0, max: 65_535 },
  FP_SWEEP_MS: { default: 5000, min: 10, max: MAX_TIMER_MS },
  FP_CHECKPOINT_MS: { default: 30_000, min: 10, max: MAX_TIMER_MS },
  FP_PX4_POLL_MS: { default: 500, min: 10, max: MAX_TIMER_MS },
  FP_TELEMETRY_RETENTION_DAYS: { default: 30, min: 1, max: 36_500 },
  // Failed API-key throttle (src/throttle.ts). FP_AUTH_MAX_FAILURES=0 turns the throttle off.
  FP_AUTH_MAX_FAILURES: { default: 20, min: 0, max: 1_000_000 },
  FP_AUTH_WINDOW_MS: { default: 60_000, min: 1000, max: MAX_TIMER_MS },
  FP_AUTH_LOCKOUT_MS: { default: 60_000, min: 1000, max: MAX_TIMER_MS },
  FP_AUTH_MAX_LOCKOUT_MS: { default: 3_600_000, min: 1000, max: MAX_TIMER_MS },
} as const satisfies Record<string, IntSetting>;

export type NumericConfig = { -readonly [K in keyof typeof SETTINGS]: number };

/** Reads every numeric setting and reports all problems at once. */
export function loadNumericConfig(env: NodeJS.ProcessEnv = process.env): NumericConfig {
  const out = {} as NumericConfig;
  const errors: string[] = [];
  for (const [name, s] of Object.entries(SETTINGS) as [keyof typeof SETTINGS, IntSetting][]) {
    try {
      out[name] = intEnv(env, name, s);
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  if (out.FP_AUTH_LOCKOUT_MS !== undefined && out.FP_AUTH_MAX_LOCKOUT_MS !== undefined
      && out.FP_AUTH_MAX_LOCKOUT_MS < out.FP_AUTH_LOCKOUT_MS) {
    errors.push(`FP_AUTH_MAX_LOCKOUT_MS (${out.FP_AUTH_MAX_LOCKOUT_MS}) must be at least FP_AUTH_LOCKOUT_MS (${out.FP_AUTH_LOCKOUT_MS})`);
  }
  if (errors.length) throw new ConfigError(`invalid configuration:\n  ${errors.join('\n  ')}`);
  return out;
}

/** Throttle options for buildApp's `authThrottle`, or false when FP_AUTH_MAX_FAILURES=0. */
export function authThrottleFromConfig(cfg: NumericConfig):
  false | { maxFailures: number; windowMs: number; lockoutMs: number; maxLockoutMs: number } {
  if (cfg.FP_AUTH_MAX_FAILURES === 0) return false;
  return {
    maxFailures: cfg.FP_AUTH_MAX_FAILURES,
    windowMs: cfg.FP_AUTH_WINDOW_MS,
    lockoutMs: cfg.FP_AUTH_LOCKOUT_MS,
    maxLockoutMs: cfg.FP_AUTH_MAX_LOCKOUT_MS,
  };
}
