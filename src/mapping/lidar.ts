/**
 * 3D LiDAR frame adapters.
 *
 * Vendors differ in the wire frame (Livox cartesian, Ouster/Velodyne spherical).
 * Every driver yields points in the sensor frame: +X forward, +Y left, +Z up.
 * Range is metres. Ouster's native range is millimetres; pass `rangeMm` and it
 * is scaled here.
 */

import { direction, type Vec3 } from './geom.ts';

export type LidarVendor = 'livox' | 'ouster' | 'velodyne' | 'cartesian';

export interface Point3 extends Vec3 {
  intensity?: number;
}

export interface SphericalReturn {
  azimuthRad: number;
  elevationRad: number;
  rangeM?: number;
  rangeMm?: number;
  intensity?: number;
}

export interface LidarFrame {
  vendor: LidarVendor;
  sensorId: string;
  points?: Point3[];
  returns?: SphericalReturn[];
}

export interface LidarDriver {
  readonly vendor: LidarVendor;
  decode(frame: LidarFrame): Point3[];
}

const rangeOf = (r: SphericalReturn): number | null => {
  if (typeof r.rangeM === 'number' && Number.isFinite(r.rangeM)) return r.rangeM;
  if (typeof r.rangeMm === 'number' && Number.isFinite(r.rangeMm)) return r.rangeMm / 1000;
  return null;
};

/** Spherical return → cartesian. A non-positive range is dropped (no return). */
export function sphericalToCartesian(r: SphericalReturn): Point3 | null {
  const range = rangeOf(r);
  if (range === null || range <= 0) return null;
  const p = direction(r.azimuthRad, r.elevationRad);
  const out = { x: p.x * range, y: p.y * range, z: p.z * range, intensity: r.intensity };
  // A non-finite angle gives NaN, which would slip past every range comparison downstream.
  return Number.isFinite(out.x + out.y + out.z) ? out : null;
}

const cartesianDriver: LidarDriver = {
  vendor: 'cartesian',
  decode: (frame) => (frame.points ?? []).filter((p) => Number.isFinite(p.x + p.y + p.z)),
};

/** Livox publishes cartesian points in the sensor frame (Mid-360 / HAP style). */
const livoxDriver: LidarDriver = { vendor: 'livox', decode: (frame) => cartesianDriver.decode(frame) };

const sphericalDriver = (vendor: 'ouster' | 'velodyne'): LidarDriver => ({
  vendor,
  decode: (frame) => (frame.returns ?? []).map(sphericalToCartesian).filter((p): p is Point3 => p !== null),
});

const DRIVERS: Record<LidarVendor, LidarDriver> = {
  cartesian: cartesianDriver,
  livox: livoxDriver,
  ouster: sphericalDriver('ouster'),
  velodyne: sphericalDriver('velodyne'),
};

export const lidarDriver = (vendor: LidarVendor): LidarDriver => DRIVERS[vendor];

export function decodeLidar(frame: LidarFrame): Point3[] {
  return lidarDriver(frame.vendor).decode(frame);
}
