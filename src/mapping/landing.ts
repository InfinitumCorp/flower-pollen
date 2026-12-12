/**
 * Safe-landing patch on an occupancy surface.
 *
 * Ingenuity flight software and the ALHAT hazard detector are not published
 * under a license this repo can copy (and some builds are export-controlled).
 * This selector is original: a local plane fit, slope from the normal, and
 * roughness as the RMS residual. It returns an advisory. It does not command
 * a landing or approve a mission.
 */

import type { Vec3 } from './geom.ts';

export interface LandingSite {
  x: number;
  y: number;
  z: number;
  slopeDeg: number;
  roughnessM: number;
  reliefM: number;
}

export interface LandingAdvisory {
  advisoryOnly: true;
  status: 'clear' | 'no-site';
  site: LandingSite | null;
  /** Why the best candidate was rejected, when status is no-site. */
  reason: string | null;
}

export interface LandingLimits {
  maxSlopeDeg: number;
  maxRoughnessM: number;
  maxReliefM: number;
  /** Horizontal bin and neighbourhood radius, metres. */
  cellM: number;
}

export const DEFAULT_LANDING_LIMITS: LandingLimits = {
  maxSlopeDeg: 8,
  maxRoughnessM: 0.15,
  maxReliefM: 0.4,
  cellM: 1,
};

interface Bin { x: number; y: number; z: number; n: number }

function binsOf(points: Vec3[], cell: number): Bin[] {
  const groups = new Map<string, Bin>();
  for (const p of points) {
    const ix = Math.floor(p.x / cell);
    const iy = Math.floor(p.y / cell);
    const key = `${ix},${iy}`;
    const g = groups.get(key) ?? { x: 0, y: 0, z: 0, n: 0 };
    g.x += p.x; g.y += p.y; g.z += p.z; g.n++;
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({ x: g.x / g.n, y: g.y / g.n, z: g.z / g.n, n: g.n }));
}

/** Plane z = ax + by + c. Returns null when the patch is too small. */
function fitPlane(patch: Bin[]): { a: number; b: number; c: number } | null {
  if (patch.length < 4) return null;
  let sxx = 0, syy = 0, sxy = 0, sx = 0, sy = 0, sz = 0, sxz = 0, syz = 0;
  const n = patch.length;
  for (const p of patch) {
    sxx += p.x * p.x; syy += p.y * p.y; sxy += p.x * p.y;
    sx += p.x; sy += p.y; sz += p.z; sxz += p.x * p.z; syz += p.y * p.z;
  }
  // Normal equations for [a, b, c].
  const A = [
    [sxx, sxy, sx],
    [sxy, syy, sy],
    [sx, sy, n],
  ];
  const b = [sxz, syz, sz];
  const m = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    if (Math.abs(m[pivot][col]) < 1e-8) return null;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const div = m[col][col];
    for (let c = col; c < 4; c++) m[col][c] /= div;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = m[r][col];
      for (let c = col; c < 4; c++) m[r][c] -= f * m[col][c];
    }
  }
  return { a: m[0][3], b: m[1][3], c: m[2][3] };
}

export function selectLandingSite(points: Vec3[], near: Vec3 | null = null, limits: LandingLimits = DEFAULT_LANDING_LIMITS): LandingAdvisory {
  const bins = binsOf(points, limits.cellM);
  let best: LandingSite | null = null;
  let bestScore = Infinity;
  let rejected = 0;
  for (const bin of bins) {
    const patch = bins.filter((o) => Math.hypot(o.x - bin.x, o.y - bin.y) <= limits.cellM * 1.5);
    const plane = fitPlane(patch);
    if (!plane) { rejected++; continue; }
    let rss = 0;
    let zMin = Infinity;
    let zMax = -Infinity;
    for (const p of patch) {
      const fit = plane.a * p.x + plane.b * p.y + plane.c;
      rss += (p.z - fit) ** 2;
      zMin = Math.min(zMin, p.z);
      zMax = Math.max(zMax, p.z);
    }
    const roughnessM = Math.sqrt(rss / patch.length);
    const slopeDeg = Math.atan(Math.hypot(plane.a, plane.b)) * 180 / Math.PI;
    const reliefM = zMax - zMin;
    if (slopeDeg > limits.maxSlopeDeg || roughnessM > limits.maxRoughnessM || reliefM > limits.maxReliefM) {
      rejected++;
      continue;
    }
    const dist = near ? Math.hypot(bin.x - near.x, bin.y - near.y) : 0;
    const score = slopeDeg + roughnessM * 10 + dist * 0.01;
    if (score < bestScore) {
      bestScore = score;
      best = { x: bin.x, y: bin.y, z: bin.z, slopeDeg, roughnessM, reliefM };
    }
  }
  if (!best) {
    return { advisoryOnly: true, status: 'no-site', site: null, reason: rejected ? 'slope, roughness, or relief' : 'not enough surface' };
  }
  return { advisoryOnly: true, status: 'clear', site: best, reason: null };
}
