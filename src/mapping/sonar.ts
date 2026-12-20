/**
 * Ultrasonic / sonar rangefinder.
 *
 * A rig is one or more beams in the body frame. Each return is range-gated,
 * jump-rejected, then median-filtered. Survivors are rays in the same occupancy
 * octree as LiDAR. This is a navigation sensor, not a weapon cue.
 */

export interface SonarBeam {
  id: string;
  azimuthRad: number;
  elevationRad: number;
  minRangeM: number;
  maxRangeM: number;
}

export interface SonarReturn {
  beamId: string;
  /** `null` is a no-return (no hit to insert). */
  rangeM: number | null;
}

export interface FilteredRange {
  beamId: string;
  rangeM: number | null;
  accepted: boolean;
  reason?: string;
}

const median = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

export interface FilterOptions {
  /** Previous accepted ranges, oldest first. Not mutated. */
  history: number[];
  window: number;
  jumpM: number;
}

/**
 * Accept `sample` onto `history` or reject it.
 * The filtered range is the window median, except when the new sample is closer
 * than that median: a real obstacle that just got nearer is kept, so a landing
 * beam is not smoothed back into clear air.
 */
export function filterRange(beam: Pick<SonarBeam, 'minRangeM' | 'maxRangeM'>, sample: number | null, opts: FilterOptions): {
  rangeM: number | null;
  accepted: boolean;
  reason?: string;
  history: number[];
} {
  if (sample === null || !Number.isFinite(sample)) {
    return { rangeM: null, accepted: false, reason: 'no return', history: opts.history };
  }
  if (sample < beam.minRangeM || sample > beam.maxRangeM) {
    return { rangeM: null, accepted: false, reason: 'outside range gate', history: opts.history };
  }
  const last = opts.history.at(-1);
  if (last !== undefined && Math.abs(sample - last) > opts.jumpM) {
    return { rangeM: null, accepted: false, reason: 'range jump', history: opts.history };
  }
  // slice(-0) keeps everything and a negative count drops from the front, so clamp to >= 1 whole sample.
  const window = Number.isFinite(opts.window) ? Math.max(1, Math.floor(opts.window)) : 1;
  const history = [...opts.history, sample].slice(-window);
  const med = median(history);
  return { rangeM: sample < med ? sample : med, accepted: true, history };
}

export function filterRig(
  beams: SonarBeam[],
  returns: SonarReturn[],
  histories: Map<string, number[]>,
  opts: { window?: number; jumpM?: number } = {},
): { filtered: FilteredRange[]; histories: Map<string, number[]> } {
  const window = opts.window ?? 5;
  const jumpM = opts.jumpM ?? 4;
  const byId = new Map(beams.map((b) => [b.id, b]));
  const next = new Map(histories);
  const filtered: FilteredRange[] = [];
  for (const ret of returns) {
    const beam = byId.get(ret.beamId);
    if (!beam) {
      filtered.push({ beamId: ret.beamId, rangeM: null, accepted: false, reason: 'unknown beam' });
      continue;
    }
    const history = next.get(beam.id) ?? [];
    const out = filterRange(beam, ret.rangeM, { history, window, jumpM });
    next.set(beam.id, out.history);
    filtered.push({ beamId: beam.id, rangeM: out.rangeM, accepted: out.accepted, reason: out.reason });
  }
  return { filtered, histories: next };
}
