/**
 * Publish shapes for the ODIN command picture and the ARGUS Observe layer.
 *
 * ODIN command-core ingests `ExternalReport` batches at `POST /api/feeds/json`
 * (`{"reports":[...]}`). Kinds, ranges and affiliation values are the ones that
 * gate documents: position, contact, friendly, neutral, unknown. Confidence is 0..1.
 * Detail is capped at 280 characters, matching that gate.
 *
 * ARGUS (`argus-military-reference` dataset loader) ingests observation records
 * with detection_id, sensor, timestamp, lat, lon, alt_m, velocity_mps, heading_deg,
 * raw_class, confidence, spectrum_anomaly, is_potential_threat.
 *
 * Neither repository publishes a license, so none of their source is copied.
 * Obstacle contacts are neutral and high-confidence so a command picture can
 * settle them as terrain instead of opening an unidentified-contact decision.
 * Nothing here approves a course or tasks an engagement.
 */

import { enuToLlh, type Llh, type Vec3 } from './geom.ts';
import { probability, type Voxel } from './occupancy.ts';

export const ODIN_SOURCE = 'json:flower-pollen';
export const DETAIL_MAX = 280;
/** At or above this, ODIN settles a stated affiliation instead of leaving the track unknown. */
export const SETTLED_CONFIDENCE = 0.85;

export type OdinKind = 'position' | 'contact';
export type OdinAffiliation = 'friendly' | 'neutral' | 'unknown';

export interface ExternalReport {
  source: string;
  kind: OdinKind;
  lat: number;
  lon: number;
  detail: string;
  sourceRef?: string;
  callsign?: string;
  confidence?: number;
  affiliation?: OdinAffiliation;
  time?: string;
}

export interface ArgusObservation {
  detection_id: string;
  sensor: string;
  timestamp: string;
  lat: number;
  lon: number;
  alt_m: number;
  velocity_mps: number;
  heading_deg: number;
  raw_class: 'unknown';
  confidence: number;
  spectrum_anomaly: false;
  is_potential_threat: false;
  note: string;
}

/** Proposed map layer. ODIN's feed gate has no voxel kind; this is not sent as a report. */
export interface MapLayer {
  schema: 'infinitum.pollen.map-layer.v1';
  mapId: string;
  frame: 'ENU';
  origin: Llh;
  resolutionM: number;
  occupied: Array<{ lat: number; lon: number; altM: number; logOdds: number }>;
  sources: string[];
}

export interface FeedBundle {
  reports: ExternalReport[];
  argusObservations: ArgusObservation[];
  mapLayer: MapLayer;
}

export interface Cluster {
  id: string;
  center: Vec3;
  logOdds: number;
  voxels: number;
}

export function clusterOccupied(voxels: Array<Voxel & { center: Vec3 }>, cellM: number, limit = 40): Cluster[] {
  // cellM <= 0 or non-finite makes every grid key NaN/Infinity and silently merges all voxels into one cluster.
  if (!Number.isFinite(cellM) || cellM <= 0) throw new RangeError('clusterOccupied: cellM must be a positive finite number');
  const groups = new Map<string, { sum: Vec3; n: number; logOdds: number }>();
  for (const v of voxels) {
    const key = `${Math.floor(v.center.x / cellM)},${Math.floor(v.center.y / cellM)},${Math.floor(v.center.z / cellM)}`;
    const g = groups.get(key) ?? { sum: { x: 0, y: 0, z: 0 }, n: 0, logOdds: -Infinity };
    g.sum = { x: g.sum.x + v.center.x, y: g.sum.y + v.center.y, z: g.sum.z + v.center.z };
    g.n += 1;
    g.logOdds = Math.max(g.logOdds, v.logOdds);
    groups.set(key, g);
  }
  return [...groups.entries()]
    .map(([id, g]) => ({
      id,
      center: { x: g.sum.x / g.n, y: g.sum.y / g.n, z: g.sum.z / g.n },
      logOdds: g.logOdds,
      voxels: g.n,
    }))
    .sort((a, b) => b.logOdds - a.logOdds || b.voxels - a.voxels)
    .slice(0, Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0);
}

const clip = (s: string) => s.length <= DETAIL_MAX ? s : s.slice(0, DETAIL_MAX);

export interface OwnshipFix {
  callsign: string;
  position: Vec3;
  time?: string;
}

export function buildFeeds(input: {
  mapId: string;
  origin: Llh;
  resolutionM: number;
  clusters: Cluster[];
  ownship: OwnshipFix[];
  sources: string[];
  time: string;
}): FeedBundle {
  const reports: ExternalReport[] = [];
  const argusObservations: ArgusObservation[] = [];
  for (const ship of input.ownship) {
    const llh = enuToLlh(input.origin, ship.position);
    reports.push({
      source: ODIN_SOURCE,
      kind: 'position',
      lat: llh.lat,
      lon: llh.lon,
      callsign: ship.callsign,
      confidence: 0.9,
      affiliation: 'friendly',
      time: ship.time ?? input.time,
      detail: clip(`POLLEN pose ${ship.callsign}`),
      sourceRef: `${input.mapId}:pose:${ship.callsign}`,
    });
  }
  for (const cluster of input.clusters) {
    const llh = enuToLlh(input.origin, cluster.center);
    const detail = clip(
      `lidar-sonar obstacle ${cluster.voxels} voxels p=${probability(cluster.logOdds).toFixed(2)} map ${input.mapId}`,
    );
    reports.push({
      source: ODIN_SOURCE,
      kind: 'contact',
      lat: llh.lat,
      lon: llh.lon,
      confidence: SETTLED_CONFIDENCE,
      affiliation: 'neutral',
      time: input.time,
      detail,
      sourceRef: `${input.mapId}:obs:${cluster.id}`,
    });
    argusObservations.push({
      detection_id: `fp-${input.mapId.slice(0, 8)}-${cluster.id.replace(/,/g, '_')}`,
      sensor: 'POLLEN-LIDAR-SONAR',
      timestamp: input.time,
      lat: llh.lat,
      lon: llh.lon,
      alt_m: llh.altM,
      velocity_mps: 0,
      heading_deg: 0,
      raw_class: 'unknown',
      confidence: SETTLED_CONFIDENCE,
      spectrum_anomaly: false,
      is_potential_threat: false,
      note: detail,
    });
  }
  const occupied = input.clusters.slice(0, 40).map((c) => {
    const llh = enuToLlh(input.origin, c.center);
    return { lat: llh.lat, lon: llh.lon, altM: llh.altM, logOdds: c.logOdds };
  });
  return {
    reports,
    argusObservations,
    mapLayer: {
      schema: 'infinitum.pollen.map-layer.v1',
      mapId: input.mapId,
      frame: 'ENU',
      origin: input.origin,
      resolutionM: input.resolutionM,
      occupied,
      sources: input.sources,
    },
  };
}
