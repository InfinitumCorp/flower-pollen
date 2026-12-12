/** Local map geometry. +X east, +Y north, +Z up. Yaw is radians CCW from east. */

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Pose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
}

export interface Llh {
  lat: number;
  lon: number;
  altM: number;
}

/** Same metre-per-degree scales as `src/geo.ts`, so a map origin lines up with mission coordinates. */
const M_PER_DEG_LAT = 110_540;
const M_PER_DEG_LON_EQ = 111_320;

export const v3 = (x: number, y: number, z: number): Vec3 => ({ x, y, z });

export function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function scale(a: Vec3, s: number): Vec3 {
  return { x: a.x * s, y: a.y * s, z: a.z * s };
}

export function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function norm(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z);
}

/** Body/sensor direction. Azimuth 0 is +X, positive toward +Y. Elevation 0 is the XY plane, positive up. */
export function direction(azimuthRad: number, elevationRad: number): Vec3 {
  const ce = Math.cos(elevationRad);
  return { x: ce * Math.cos(azimuthRad), y: ce * Math.sin(azimuthRad), z: Math.sin(elevationRad) };
}

/** ZYX yaw-pitch-roll. Identity pose leaves +X pointing east. */
export function rotation(pose: Pick<Pose, 'yaw' | 'pitch' | 'roll'>): number[][] {
  const cy = Math.cos(pose.yaw);
  const sy = Math.sin(pose.yaw);
  const cp = Math.cos(pose.pitch);
  const sp = Math.sin(pose.pitch);
  const cr = Math.cos(pose.roll);
  const sr = Math.sin(pose.roll);
  return [
    [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
    [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
    [-sp, cp * sr, cp * cr],
  ];
}

export function mul(R: number[][], p: Vec3): Vec3 {
  return {
    x: R[0][0] * p.x + R[0][1] * p.y + R[0][2] * p.z,
    y: R[1][0] * p.x + R[1][1] * p.y + R[1][2] * p.z,
    z: R[2][0] * p.x + R[2][1] * p.y + R[2][2] * p.z,
  };
}

export function transformPoint(pose: Pose, sensor: Vec3): Vec3 {
  return add(mul(rotation(pose), sensor), pose);
}

export function enuToLlh(origin: Llh, p: Vec3): Llh {
  const lat = origin.lat + p.y / M_PER_DEG_LAT;
  const lon = origin.lon + p.x / (M_PER_DEG_LON_EQ * Math.cos((origin.lat * Math.PI) / 180));
  return { lat, lon, altM: origin.altM + p.z };
}

export function llhDeltaEnu(from: Llh, to: Llh): Vec3 {
  return {
    x: (to.lon - from.lon) * M_PER_DEG_LON_EQ * Math.cos((from.lat * Math.PI) / 180),
    y: (to.lat - from.lat) * M_PER_DEG_LAT,
    z: to.altM - from.altM,
  };
}

/** Yaw of a rotation's first column, for a small pitch/roll correction on top of a reported pose. */
export function yawOf(R: number[][]): number {
  return Math.atan2(R[1][0], R[0][0]);
}
