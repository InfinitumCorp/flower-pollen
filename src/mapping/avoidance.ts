/**
 * Low-altitude landing and close-quarters obstacle hooks.
 *
 * The result is an advisory for the vehicle and the operator. It does not arm,
 * launch, approve a mission, or task an engagement.
 */

export type LandingAdvice = 'clear' | 'hold' | 'abort';
export type CloseQuartersAdvice = 'clear' | 'slow' | 'stop';

export interface BeamRange {
  id: string;
  azimuthRad: number;
  elevationRad: number;
  rangeM: number;
}

export interface AvoidanceThresholds {
  /** Downward beams closer than this abort a landing. */
  landingAbortM: number;
  /** Downward beams closer than this hold the descent. */
  landingHoldM: number;
  /** Any beam closer than this is a stop. */
  stopM: number;
  /** Any beam closer than this is a slow-down. */
  slowM: number;
  /** Elevation below this (radians) is treated as a landing beam. About -60°. */
  downElevationRad: number;
}

export const DEFAULT_THRESHOLDS: AvoidanceThresholds = {
  landingAbortM: 1.5,
  landingHoldM: 3,
  stopM: 1.2,
  slowM: 3,
  downElevationRad: -1.0,
};

export interface ObstacleHit {
  beamId: string;
  rangeM: number;
  azimuthRad: number;
  elevationRad: number;
  landing: boolean;
}

export interface AvoidanceAdvisory {
  landing: LandingAdvice;
  closeQuarters: CloseQuartersAdvice;
  nearestM: number | null;
  obstacles: ObstacleHit[];
  /** Always true: this object must not be treated as a command. */
  advisoryOnly: true;
}

export function advise(beams: BeamRange[], thresholds: AvoidanceThresholds = DEFAULT_THRESHOLDS): AvoidanceAdvisory {
  // A NaN threshold makes every comparison false, which would report 'clear' for any obstacle.
  for (const [k, v] of Object.entries(thresholds)) {
    if (!Number.isFinite(v)) throw new RangeError(`avoidance threshold ${k} must be a finite number`);
  }
  const obstacles: ObstacleHit[] = [];
  let nearestM: number | null = null;
  let landing: LandingAdvice = 'clear';
  let closeQuarters: CloseQuartersAdvice = 'clear';
  for (const b of beams) {
    if (!Number.isFinite(b.rangeM)) continue;
    if (nearestM === null || b.rangeM < nearestM) nearestM = b.rangeM;
    // An unreadable elevation fails safe: treat the beam as a landing beam rather than ignoring it.
    const landingBeam = !(b.elevationRad > thresholds.downElevationRad);
    const near = b.rangeM <= thresholds.slowM || (landingBeam && b.rangeM <= thresholds.landingHoldM);
    if (near) {
      obstacles.push({
        beamId: b.id, rangeM: b.rangeM, azimuthRad: b.azimuthRad, elevationRad: b.elevationRad, landing: landingBeam,
      });
    }
    if (landingBeam && b.rangeM <= thresholds.landingAbortM) landing = 'abort';
    else if (landingBeam && b.rangeM <= thresholds.landingHoldM && landing !== 'abort') landing = 'hold';
    if (b.rangeM <= thresholds.stopM) closeQuarters = 'stop';
    else if (b.rangeM <= thresholds.slowM && closeQuarters !== 'stop') closeQuarters = 'slow';
  }
  return { landing, closeQuarters, nearestM, obstacles, advisoryOnly: true };
}
