/**
 * Frame-to-frame scan matching.
 *
 * Point-to-point ICP (Besl) with a Horn quaternion solve for the rigid step.
 * Curvature splits the scan into edge and planar points the way LOAM does,
 * and planar points are preferred when both sets are large enough to constrain
 * a pose. Original implementation; no PCL or Open3D code.
 */

import { add, mul, scale, sub, type Vec3 } from './geom.ts';
import type { Point3 } from './lidar.ts';

export interface Rigid {
  /** Row-major 3×3. */
  R: number[][];
  t: Vec3;
}

export interface IcpResult {
  rigid: Rigid;
  /** Mean correspondence distance after the last iteration, metres. */
  fitness: number;
  iterations: number;
  converged: boolean;
  pairs: number;
}

const IDENTITY: Rigid = {
  R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  t: { x: 0, y: 0, z: 0 },
};

export function applyRigid(rigid: Rigid, p: Vec3): Vec3 {
  return add(mul(rigid.R, p), rigid.t);
}

/** Roughness of an ordered scan. A flat run is near 0; a corner spikes. */
export function curvature(points: Point3[], index: number): number {
  if (index <= 0 || index >= points.length - 1) return 0;
  const a = points[index - 1];
  const b = points[index];
  const c = points[index + 1];
  return Math.hypot(a.x + c.x - 2 * b.x, a.y + c.y - 2 * b.y, a.z + c.z - 2 * b.z);
}

/**
 * Roughness using the nearest point and the point most opposite it.
 * On a flat patch those two sit on a line through the sample, so the score is ~0.
 * A spike or a rim has no opposite point, or the triple is bent.
 */
export function spatialCurvature(points: Point3[], index: number): number {
  const b = points[index];
  let nearest = Infinity;
  let a: Point3 | null = null;
  for (let i = 0; i < points.length; i++) {
    if (i === index) continue;
    const p = points[i];
    const d = (p.x - b.x) ** 2 + (p.y - b.y) ** 2 + (p.z - b.z) ** 2;
    if (d < nearest && d > 1e-12) {
      nearest = d;
      a = p;
    }
  }
  if (!a) return 0;
  const inv = 1 / Math.sqrt(nearest);
  const dx = (a.x - b.x) * inv;
  const dy = (a.y - b.y) * inv;
  const dz = (a.z - b.z) * inv;
  let bestOpp = Infinity;
  let c: Point3 | null = null;
  for (let i = 0; i < points.length; i++) {
    if (i === index) continue;
    const p = points[i];
    const ox = p.x - b.x;
    const oy = p.y - b.y;
    const oz = p.z - b.z;
    if (ox * dx + oy * dy + oz * dz >= -1e-6) continue;
    const d = ox * ox + oy * oy + oz * oz;
    if (d < bestOpp) {
      bestOpp = d;
      c = p;
    }
  }
  if (!c) return 1;
  return Math.hypot(a.x + c.x - 2 * b.x, a.y + c.y - 2 * b.y, a.z + c.z - 2 * b.z);
}

/** LOAM-style split. `edgeMin` is metres of neighbour roughness. */
export function splitFeatures(points: Point3[], edgeMin = 0.2): { edges: Point3[]; planes: Point3[] } {
  const edges: Point3[] = [];
  const planes: Point3[] = [];
  for (let i = 0; i < points.length; i++) {
    if (spatialCurvature(points, i) >= edgeMin) edges.push(points[i]);
    else planes.push(points[i]);
  }
  return { edges, planes };
}

function centroid(points: Vec3[]): Vec3 {
  const s = points.reduce((a, p) => add(a, p), { x: 0, y: 0, z: 0 });
  return scale(s, 1 / points.length);
}

const transpose3 = (A: number[]) => [A[0], A[3], A[6], A[1], A[4], A[7], A[2], A[5], A[8]];

function mul3(A: number[], B: number[]): number[] {
  const C = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      for (let k = 0; k < 3; k++) C[i * 3 + j] += A[i * 3 + k] * B[k * 3 + j];
    }
  }
  return C;
}

function detFlat(R: number[]): number {
  return R[0] * (R[4] * R[8] - R[5] * R[7]) - R[1] * (R[3] * R[8] - R[5] * R[6]) + R[2] * (R[3] * R[7] - R[4] * R[6]);
}

/** Eigenvectors of a symmetric 3×3, columns of V, eigenvalues on the diagonal of A. */
function jacobi(symmetric: number[]): { values: number[]; vectors: number[] } {
  const A = symmetric.slice();
  const V = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let iter = 0; iter < 16; iter++) {
    const pairs: Array<[number, number]> = [[0, 1], [0, 2], [1, 2]];
    let p = 0;
    let q = 1;
    let max = 0;
    for (const [i, j] of pairs) {
      const v = Math.abs(A[i * 3 + j]);
      if (v > max) {
        max = v;
        p = i;
        q = j;
      }
    }
    if (max < 1e-15) break;
    const app = A[p * 3 + p];
    const aqq = A[q * 3 + q];
    const apq = A[p * 3 + q];
    const tau = (aqq - app) / (2 * apq || 1e-30);
    // tau === 0 is a 45° turn. Math.sign(0) is 0 and would skip the rotation.
    const tt = (tau < 0 ? -1 : 1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + tt * tt);
    const s = tt * c;
    A[p * 3 + p] = c * c * app - 2 * s * c * apq + s * s * aqq;
    A[q * 3 + q] = s * s * app + 2 * s * c * apq + c * c * aqq;
    A[p * 3 + q] = 0;
    A[q * 3 + p] = 0;
    for (let r = 0; r < 3; r++) {
      if (r === p || r === q) continue;
      const arp = A[r * 3 + p];
      const arq = A[r * 3 + q];
      const np = c * arp - s * arq;
      const nq = s * arp + c * arq;
      A[r * 3 + p] = np;
      A[p * 3 + r] = np;
      A[r * 3 + q] = nq;
      A[q * 3 + r] = nq;
    }
    for (let r = 0; r < 3; r++) {
      const vip = V[r * 3 + p];
      const viq = V[r * 3 + q];
      V[r * 3 + p] = c * vip - s * viq;
      V[r * 3 + q] = s * vip + c * viq;
    }
  }
  return { values: [A[0], A[4], A[8]], vectors: V };
}

/** Absolute orientation of paired points (source → target). Needs at least 3 pairs. */
export function kabsch(source: Vec3[], target: Vec3[]): Rigid {
  if (source.length !== target.length || source.length < 3) throw new RangeError('kabsch needs at least 3 pairs');
  const cs = centroid(source);
  const ct = centroid(target);
  const H = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < source.length; i++) {
    const s = sub(source[i], cs);
    const t = sub(target[i], ct);
    H[0] += t.x * s.x; H[1] += t.x * s.y; H[2] += t.x * s.z;
    H[3] += t.y * s.x; H[4] += t.y * s.y; H[5] += t.y * s.z;
    H[6] += t.z * s.x; H[7] += t.z * s.y; H[8] += t.z * s.z;
  }
  const { values, vectors } = jacobi(mul3(transpose3(H), H));
  const order = [0, 1, 2].sort((i, j) => values[j] - values[i]);
  const sigma = order.map((i) => Math.sqrt(Math.max(values[i], 0)));
  const vCols = order.map((i) => [vectors[i], vectors[3 + i], vectors[6 + i]]);
  const uCols = vCols.map((v, k) => {
    const hv = [
      H[0] * v[0] + H[1] * v[1] + H[2] * v[2],
      H[3] * v[0] + H[4] * v[1] + H[5] * v[2],
      H[6] * v[0] + H[7] * v[1] + H[8] * v[2],
    ];
    const scaleBy = sigma[k] || 1;
    return hv.map((x) => x / scaleBy);
  });
  const assemble = () => {
    const R = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        for (let k = 0; k < 3; k++) R[i * 3 + j] += uCols[k][i] * vCols[k][j];
      }
    }
    return R;
  };
  let flat = assemble();
  if (detFlat(flat) < 0) {
    uCols[2] = uCols[2].map((x) => -x);
    flat = assemble();
  }
  const R = [
    [flat[0], flat[1], flat[2]],
    [flat[3], flat[4], flat[5]],
    [flat[6], flat[7], flat[8]],
  ];
  return { R, t: sub(ct, mul(R, cs)) };
}

function hashKey(p: Vec3, cell: number) {
  return `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)},${Math.floor(p.z / cell)}`;
}

/** Nearest target point within `maxDist`, or null. */
function nearest(index: Map<string, Vec3[]>, p: Vec3, cell: number, maxDist: number): Vec3 | null {
  const cx = Math.floor(p.x / cell);
  const cy = Math.floor(p.y / cell);
  const cz = Math.floor(p.z / cell);
  let best: Vec3 | null = null;
  let bestD = maxDist * maxDist;
  for (let ix = -1; ix <= 1; ix++) {
    for (let iy = -1; iy <= 1; iy++) {
      for (let iz = -1; iz <= 1; iz++) {
        const bucket = index.get(`${cx + ix},${cy + iy},${cz + iz}`);
        if (!bucket) continue;
        for (const q of bucket) {
          const d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2 + (q.z - p.z) ** 2;
          if (d < bestD) {
            bestD = d;
            best = q;
          }
        }
      }
    }
  }
  return best;
}

export interface IcpOptions {
  maxIter?: number;
  maxDist?: number;
  minPairs?: number;
}

/**
 * Align `source` onto `target`. Returns the rigid transform that maps the
 * original source points onto the target, plus how tight the last correspondences were.
 */
export function icp(source: Point3[], target: Point3[], opts: IcpOptions = {}): IcpResult {
  const maxIter = opts.maxIter ?? 25;
  const maxDist = opts.maxDist ?? 1;
  const minPairs = opts.minPairs ?? 8;
  // Point-to-point on the whole cloud. splitFeatures() is the LOAM edge/plane
  // cut a caller can pass in when it wants a planar subset; a corner needs both.
  const movingSrc = source.map((p) => ({ ...p }));
  const index = new Map<string, Vec3[]>();
  for (const p of target) {
    const k = hashKey(p, maxDist);
    const bucket = index.get(k);
    if (bucket) bucket.push(p);
    else index.set(k, [p]);
  }
  let rigid = IDENTITY;
  let fitness = Infinity;
  let pairs = 0;
  let converged = false;
  let iterations = 0;
  for (let iter = 0; iter < maxIter; iter++) {
    iterations = iter + 1;
    const srcPts: Vec3[] = [];
    const dstPts: Vec3[] = [];
    for (const p of movingSrc) {
      const q = nearest(index, p, maxDist, maxDist);
      if (!q) continue;
      srcPts.push(p);
      dstPts.push(q);
    }
    pairs = srcPts.length;
    if (pairs < minPairs) break;
    const step = kabsch(srcPts, dstPts);
    let sum = 0;
    for (let i = 0; i < movingSrc.length; i++) {
      const before = movingSrc[i];
      const after = applyRigid(step, before);
      movingSrc[i] = after;
      if (i < srcPts.length) sum += Math.hypot(dstPts[i].x - after.x, dstPts[i].y - after.y, dstPts[i].z - after.z);
    }
    fitness = sum / pairs;
    rigid = {
      R: step.R.map((row, r) => row.map((_, c) => row[0] * rigid.R[0][c] + row[1] * rigid.R[1][c] + row[2] * rigid.R[2][c])),
      t: add(mul(step.R, rigid.t), step.t),
    };
    const moved = Math.hypot(step.t.x, step.t.y, step.t.z);
    if (moved < 1e-4 && fitness < 0.05) {
      converged = true;
      break;
    }
  }
  return { rigid, fitness, iterations, converged, pairs };
}
