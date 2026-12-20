/**
 * OctoMap-style occupancy octree.
 *
 * Leaves are a sparse voxel grid of log-odds. A hit adds evidence, a miss removes it,
 * and both are clamped. Ancestor cells store the max occupied log-odds of their
 * children so a coarse query still sees an obstacle. This is original code: the
 * update rule is the published log-odds model, not a copy of the octomap library
 * (BSD-3-Clause, not vendored).
 */

import type { Vec3 } from './geom.ts';

/** Stronger than a few grazing misses, so a surface stays occupied. */
export const LOG_ODDS_HIT = 2;
export const LOG_ODDS_MISS = -0.4;
export const LOG_ODDS_MIN = -2;
export const LOG_ODDS_MAX = 3.5;
/** One hit (2) is occupied. One miss (-0.4) is free. Values in between stay unknown. */
export const OCCUPIED_LOG_ODDS = 0.4;

const MAX_ANCESTOR = 6;
const MAX_RAY_CELLS = 8_000;

export interface Voxel {
  ix: number;
  iy: number;
  iz: number;
  logOdds: number;
}

export type Occupancy = 'occupied' | 'free' | 'unknown';

export const probability = (logOdds: number) => 1 / (1 + Math.exp(-logOdds));

export const occupancyOf = (logOdds: number | undefined): Occupancy => {
  if (logOdds === undefined) return 'unknown';
  if (logOdds >= OCCUPIED_LOG_ODDS) return 'occupied';
  if (logOdds <= LOG_ODDS_MISS) return 'free';
  return 'unknown';
};

const clamp = (v: number) => Math.min(LOG_ODDS_MAX, Math.max(LOG_ODDS_MIN, v));

/** Non-positive resolution or non-finite endpoints would otherwise yield 8000 garbage cells. */
function assertRay(a: Vec3, b: Vec3, resolution: number): void {
  if (!Number.isFinite(resolution) || resolution <= 0) throw new RangeError('resolution must be positive and finite');
  if (![a.x, a.y, a.z, b.x, b.y, b.z].every(Number.isFinite)) throw new RangeError('ray endpoints must be finite');
}

/** Voxels a segment crosses, including both ends. Grid index is `floor(coord / resolution)`. */
export function traverseVoxels(a: Vec3, b: Vec3, resolution: number): Array<[number, number, number]> {
  assertRay(a, b, resolution);
  const cells: Array<[number, number, number]> = [];
  let ix = Math.floor(a.x / resolution);
  let iy = Math.floor(a.y / resolution);
  let iz = Math.floor(a.z / resolution);
  const ex = Math.floor(b.x / resolution);
  const ey = Math.floor(b.y / resolution);
  const ez = Math.floor(b.z / resolution);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const stepX = Math.sign(dx);
  const stepY = Math.sign(dy);
  const stepZ = Math.sign(dz);
  const tDeltaX = stepX !== 0 ? Math.abs(resolution / dx) : Infinity;
  const tDeltaY = stepY !== 0 ? Math.abs(resolution / dy) : Infinity;
  const tDeltaZ = stepZ !== 0 ? Math.abs(resolution / dz) : Infinity;
  const boundary = (i: number, step: number) => (step > 0 ? (i + 1) * resolution : i * resolution);
  let tMaxX = stepX !== 0 ? (boundary(ix, stepX) - a.x) / dx : Infinity;
  let tMaxY = stepY !== 0 ? (boundary(iy, stepY) - a.y) / dy : Infinity;
  let tMaxZ = stepZ !== 0 ? (boundary(iz, stepZ) - a.z) / dz : Infinity;
  cells.push([ix, iy, iz]);
  for (let n = 0; n < MAX_RAY_CELLS && (ix !== ex || iy !== ey || iz !== ez); n++) {
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      ix += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      iy += stepY;
      tMaxY += tDeltaY;
    } else {
      iz += stepZ;
      tMaxZ += tDeltaZ;
    }
    cells.push([ix, iy, iz]);
  }
  return cells;
}

/** How many voxels `traverseVoxels` will visit for a segment, without walking it. */
export function rayCells(a: Vec3, b: Vec3, resolution: number): number {
  assertRay(a, b, resolution);
  const steps = (p: number, q: number) => Math.abs(Math.floor(q / resolution) - Math.floor(p / resolution));
  return Math.min(MAX_RAY_CELLS, steps(a.x, b.x) + steps(a.y, b.y) + steps(a.z, b.z)) + 1;
}

export class OccupancyOctree {
  readonly resolution: number;
  /** `level:ix,iy,iz` → log-odds. Level 0 is the leaf. */
  private readonly cells = new Map<string, number>();
  /** Leaf keys whose value differs from what `load` brought in. */
  private readonly dirty = new Set<string>();

  constructor(resolution: number) {
    if (!(resolution > 0)) throw new RangeError('resolution must be positive');
    this.resolution = resolution;
  }

  private key(level: number, ix: number, iy: number, iz: number) {
    return `${level}:${ix},${iy},${iz}`;
  }

  get(ix: number, iy: number, iz: number): number | undefined {
    return this.cells.get(this.key(0, ix, iy, iz));
  }

  /** Leaf centre in map metres. */
  center(ix: number, iy: number, iz: number): Vec3 {
    const h = this.resolution / 2;
    return { x: ix * this.resolution + h, y: iy * this.resolution + h, z: iz * this.resolution + h };
  }

  indexAt(p: Vec3): [number, number, number] {
    return [Math.floor(p.x / this.resolution), Math.floor(p.y / this.resolution), Math.floor(p.z / this.resolution)];
  }

  stateAt(p: Vec3): { logOdds: number | null; occupancy: Occupancy } {
    const [ix, iy, iz] = this.indexAt(p);
    const logOdds = this.get(ix, iy, iz);
    return { logOdds: logOdds ?? null, occupancy: occupancyOf(logOdds) };
  }

  /**
   * Coarse query. `level` 0 is the leaf; higher levels are ancestor cells that
   * read occupied when any descendant hit was integrated.
   */
  stateAtLevel(ix: number, iy: number, iz: number, level: number): Occupancy {
    const logOdds = this.cells.get(this.key(level, ix, iy, iz));
    return occupancyOf(logOdds);
  }

  private write(level: number, ix: number, iy: number, iz: number, logOdds: number) {
    this.cells.set(this.key(level, ix, iy, iz), logOdds);
  }

  private bumpLeaf(ix: number, iy: number, iz: number, delta: number) {
    const prev = this.get(ix, iy, iz);
    const next = clamp((prev ?? 0) + delta);
    // A leaf already at a clamp does not change, so it is not marked for saving.
    if (next !== prev) this.dirty.add(this.key(0, ix, iy, iz));
    this.write(0, ix, iy, iz, next);
    if (next >= OCCUPIED_LOG_ODDS) {
      let px = ix;
      let py = iy;
      let pz = iz;
      for (let level = 1; level <= MAX_ANCESTOR; level++) {
        px = Math.floor(px / 2);
        py = Math.floor(py / 2);
        pz = Math.floor(pz / 2);
        const prev = this.cells.get(this.key(level, px, py, pz)) ?? 0;
        if (next > prev) this.write(level, px, py, pz, next);
      }
    }
  }

  /**
   * Ray from the sensor origin to an endpoint. Cells along the ray (except the
   * sensor cell) are free. The endpoint cell is occupied when `hit` is set.
   */
  integrateRay(origin: Vec3, end: Vec3, hit: boolean): { updated: number } {
    // The walk never reaches a NaN or infinite cell; it would run to the cap and store junk keys.
    if (![origin.x, origin.y, origin.z, end.x, end.y, end.z].every(Number.isFinite)) return { updated: 0 };
    const [ex, ey, ez] = this.indexAt(end);
    const endKey = `${ex},${ey},${ez}`;
    const seen = new Set<string>();
    let updated = 0;
    for (const [ix, iy, iz] of traverseVoxels(origin, end, this.resolution)) {
      const key = `${ix},${iy},${iz}`;
      if (key === endKey || seen.has(key)) continue;
      // The sensor cell is the first one; leaving it unknown avoids carving out the vehicle.
      if (seen.size === 0 && key === `${this.indexAt(origin).join(',')}`) {
        seen.add(key);
        continue;
      }
      seen.add(key);
      this.bumpLeaf(ix, iy, iz, LOG_ODDS_MISS);
      updated++;
    }
    this.bumpLeaf(ex, ey, ez, hit ? LOG_ODDS_HIT : LOG_ODDS_MISS);
    return { updated: updated + 1 };
  }

  leaves(): Voxel[] {
    const out: Voxel[] = [];
    for (const [key, logOdds] of this.cells) {
      if (!key.startsWith('0:')) continue;
      const [ix, iy, iz] = key.slice(2).split(',').map(Number);
      out.push({ ix, iy, iz, logOdds });
    }
    return out;
  }

  /** Leaves added or altered since loading: the only rows a save has to write. */
  changedLeaves(): Voxel[] {
    return [...this.dirty].map((key) => {
      const [ix, iy, iz] = key.slice(2).split(',').map(Number);
      return { ix, iy, iz, logOdds: this.cells.get(key)! };
    });
  }

  occupiedLeaves(): Voxel[] {
    return this.leaves().filter((v) => v.logOdds >= OCCUPIED_LOG_ODDS);
  }

  /** Conservative fusion: an occupied cell is never cleared by the other map. */
  mergeVoxel(ix: number, iy: number, iz: number, logOdds: number) {
    const prev = this.get(ix, iy, iz);
    if (prev === undefined) {
      this.bumpLeaf(ix, iy, iz, logOdds);
      return;
    }
    if (logOdds > prev) this.bumpLeaf(ix, iy, iz, logOdds - prev);
  }

  load(voxels: Voxel[]) {
    for (const v of voxels) {
      const key = this.key(0, v.ix, v.iy, v.iz);
      const pending = this.dirty.has(key);
      this.mergeVoxel(v.ix, v.iy, v.iz, v.logOdds);
      if (!pending) this.dirty.delete(key);
    }
  }
}
