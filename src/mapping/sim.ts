/**
 * Synthetic LiDAR sweeps and sonar returns for tests and benches.
 * A scene is a set of axis-aligned boxes in the map frame.
 */

import { add, direction, mul, rotation, scale, sub, type Pose, type Vec3 } from './geom.ts';
import type { Point3 } from './lidar.ts';

export interface Aabb {
  min: Vec3;
  max: Vec3;
}

export function boxCloud(min: Vec3, max: Vec3, step: number): Point3[] {
  const points: Point3[] = [];
  const pushFace = (fixed: 'x' | 'y' | 'z', value: number) => {
    const a = fixed === 'x' ? 'y' : 'x';
    const b = fixed === 'z' ? 'y' : 'z';
    const a0 = fixed === 'x' ? min.y : min.x;
    const a1 = fixed === 'x' ? max.y : max.x;
    const b0 = fixed === 'z' ? min.y : min.z;
    const b1 = fixed === 'z' ? max.y : max.z;
    for (let u = a0; u <= a1 + 1e-9; u += step) {
      for (let v = b0; v <= b1 + 1e-9; v += step) {
        const p = { x: 0, y: 0, z: 0, intensity: 1 };
        p[fixed] = value;
        p[a] = Math.min(u, a1);
        p[b] = Math.min(v, b1);
        points.push(p);
      }
    }
  };
  pushFace('x', min.x);
  pushFace('x', max.x);
  pushFace('y', min.y);
  pushFace('y', max.y);
  pushFace('z', min.z);
  pushFace('z', max.z);
  return points;
}

/** Three mutually perpendicular faces. Enough structure for ICP to lock a pose. */
export function cornerCloud(size: number, step: number): Point3[] {
  const points: Point3[] = [];
  for (let a = 0; a <= size + 1e-9; a += step) {
    for (let b = 0; b <= size + 1e-9; b += step) {
      points.push({ x: 0, y: a, z: b, intensity: 1 });
      points.push({ x: a, y: 0, z: b, intensity: 1 });
      points.push({ x: a, y: b, z: 0, intensity: 1 });
    }
  }
  return points;
}

export function applyPose(points: Point3[], pose: Pose): Point3[] {
  const R = rotation(pose);
  return points.map((p) => {
    const w = add(mul(R, p), pose);
    return { ...w, intensity: p.intensity };
  });
}

/** Inverse of a yaw/pitch/roll pose: map point → sensor point. */
export function worldToSensor(points: Point3[], pose: Pose): Point3[] {
  const R = rotation(pose);
  const Rt = [0, 1, 2].map((c) => [R[0][c], R[1][c], R[2][c]]);
  return points.map((p) => {
    const d = sub(p, pose);
    const s = mul(Rt, d);
    return { ...s, intensity: p.intensity };
  });
}

function rayAabb(origin: Vec3, dir: Vec3, box: Aabb, maxRange: number): number | null {
  let tMin = 0;
  let tMax = maxRange;
  for (const axis of ['x', 'y', 'z'] as const) {
    const o = origin[axis];
    const d = dir[axis];
    const mn = box.min[axis];
    const mx = box.max[axis];
    if (Math.abs(d) < 1e-12) {
      if (o < mn || o > mx) return null;
      continue;
    }
    let t1 = (mn - o) / d;
    let t2 = (mx - o) / d;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tMin = Math.max(tMin, t1);
    tMax = Math.min(tMax, t2);
    if (tMin > tMax) return null;
  }
  return tMin > 1e-4 ? tMin : tMax > 1e-4 ? tMax : null;
}

/** First hit of a body-frame beam against the scene, or null. */
export function simulateSonar(
  pose: Pose,
  azimuthRad: number,
  elevationRad: number,
  maxRangeM: number,
  boxes: Aabb[],
): number | null {
  const dirBody = direction(azimuthRad, elevationRad);
  const dir = mul(rotation(pose), dirBody);
  const origin = pose;
  let best: number | null = null;
  for (const box of boxes) {
    const t = rayAabb(origin, dir, box, maxRangeM);
    if (t !== null && (best === null || t < best)) best = t;
  }
  return best;
}

export function pointOnRay(pose: Pose, azimuthRad: number, elevationRad: number, rangeM: number): Vec3 {
  return add(pose, scale(mul(rotation(pose), direction(azimuthRad, elevationRad)), rangeM));
}
