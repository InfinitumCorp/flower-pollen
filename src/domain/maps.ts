/**
 * LiDAR / sonar occupancy maps for a Flower station's aircraft.
 *
 * Ingest updates the octree and a navigation advisory. Publishing builds an ODIN
 * feed batch and ARGUS observations. It does not approve a mission, change an
 * aircraft state, or task an engagement.
 */

import { randomUUID } from 'node:crypto';
import { type DB, type Row, all, one, run, now, tx, safeLimit } from '../db.ts';
import { record } from '../ledger.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { getAircraftRow, raiseAlert } from './fleet.ts';
import type { Principal } from '../auth.ts';
import { actorOf, requireStationScope } from '../auth.ts';
import {
  add, direction, enuToLlh, llhDeltaEnu, mul, rotation, scale, transformPoint, yawOf,
  type Llh, type Pose, type Vec3,
} from '../mapping/geom.ts';
import { decodeLidar, type LidarFrame, type Point3 } from '../mapping/lidar.ts';
import { OCCUPIED_LOG_ODDS, OccupancyOctree, probability, rayCells } from '../mapping/occupancy.ts';
import { applyRigid, icp, type Rigid } from '../mapping/icp.ts';
import { filterRig, type SonarBeam, type SonarReturn } from '../mapping/sonar.ts';
import { advise, type AvoidanceAdvisory, type BeamRange } from '../mapping/avoidance.ts';
import { toPcd, toPly, type ExportPoint } from '../mapping/export.ts';
import { buildFeeds, clusterOccupied, type FeedBundle } from '../mapping/feeds.ts';
import { publishBundle, type PublishTarget } from '../mapping/publish.ts';
import { checkIn, freshMonitor } from '../mapping/fdir.ts';
import { selectLandingSite, type LandingAdvisory } from '../mapping/landing.ts';
import { POLLEN_MAP_APID, SEG_UNSEGMENTED, encodeSpacePacket } from '../mapping/ccsds.ts';
import { writeMcap } from '../mapping/mcap.ts';

const MAX_RANGE_M = 80;
const MIN_RANGE_M = 0.15;
const CLUSTER_M = 2;
const SCAN_CAP = 600;
// Ray casting is synchronous on the same thread as the safety sweep and abort requests, so both are bounded.
/** Most voxels one LiDAR frame may cross. A full 4000-point frame at 80 m and 0.5 m resolution needs about 1M. */
export const MAX_FRAME_VOXELS = 1_500_000;
/** A map holding this many voxels takes no more LiDAR frames: a wide frame can load all of them. */
export const MAX_MAP_VOXELS = 2_000_000;
/** Most cells one fuse may fill when the source map is coarser than the destination. */
export const MAX_FUSE_CELLS = 500_000;

export interface MapPose extends Pose {}

export interface CreateMapInput {
  name: string;
  missionId?: string | null;
  stationId?: string | null;
  originLat: number;
  originLon: number;
  originAltM: number;
  resolutionM: number;
}

const originOf = (r: Row): Llh => ({ lat: r.origin_lat, lon: r.origin_lon, altM: r.origin_alt_m });

const mapView = (r: Row, extra: { occupied?: number; aircraft?: string[] } = {}) => ({
  id: r.id,
  name: r.name,
  missionId: r.mission_id,
  stationId: r.station_id,
  origin: originOf(r),
  resolutionM: r.resolution_m,
  sources: JSON.parse(r.sources) as string[],
  occupied: extra.occupied ?? null,
  aircraft: extra.aircraft ?? null,
  createdAt: r.created_at,
});

function mapRow(db: DB, id: string): Row {
  const r = typeof id === 'string' ? one(db, 'SELECT * FROM occupancy_maps WHERE id = ?', id) : undefined;
  if (!r) throw notFound('map');
  return r;
}

function scopeMap(p: Principal, row: Row) {
  if (p.role === 'station') {
    if (!row.station_id) throw conflict('map is not bound to a station');
    requireStationScope(p, row.station_id);
  }
}

function treeOf(resolution: number, rows: Row[]): OccupancyOctree {
  const tree = new OccupancyOctree(resolution);
  tree.load(rows.map((r) => ({ ix: r.ix, iy: r.iy, iz: r.iz, logOdds: r.log_odds })));
  return tree;
}

/** Stored leaves inside the box around these cells. A ray never leaves the box around its two ends. */
function loadBox(db: DB, id: string, resolution: number, cells: Array<[number, number, number]>) {
  if (!cells.length) return new OccupancyOctree(resolution);
  const lo = [...cells[0]];
  const hi = [...cells[0]];
  for (const cell of cells) {
    for (let i = 0; i < 3; i++) {
      lo[i] = Math.min(lo[i], cell[i]);
      hi[i] = Math.max(hi[i], cell[i]);
    }
  }
  return treeOf(resolution, all(db,
    `SELECT ix, iy, iz, log_odds FROM occupancy_voxels
     WHERE map_id = ? AND ix BETWEEN ? AND ? AND iy BETWEEN ? AND ? AND iz BETWEEN ? AND ?`,
    id, lo[0], hi[0], lo[1], hi[1], lo[2], hi[2]));
}

/** Loads what integrating rays from `origin` to each of `ends` can read or write. */
function loadRays(db: DB, id: string, resolution: number, origin: Vec3, ends: Vec3[]) {
  const grid = new OccupancyOctree(resolution);
  return loadBox(db, id, resolution, ends.length ? [origin, ...ends].map((p) => grid.indexAt(p)) : []);
}

const countOccupied = (db: DB, id: string) =>
  Number(one(db, 'SELECT COUNT(*) AS n FROM occupancy_voxels WHERE map_id = ? AND log_odds >= ?', id, OCCUPIED_LOG_ODDS)!.n);

/** Occupied leaves only, for readers that never look at free or unknown space. */
const loadOccupied = (db: DB, id: string, resolution: number) =>
  treeOf(resolution, all(db, 'SELECT ix, iy, iz, log_odds FROM occupancy_voxels WHERE map_id = ? AND log_odds >= ?', id, OCCUPIED_LOG_ODDS));

function saveTree(db: DB, id: string, tree: OccupancyOctree) {
  const ins = db.prepare(
    `INSERT INTO occupancy_voxels (map_id, ix, iy, iz, log_odds) VALUES (?,?,?,?,?)
     ON CONFLICT(map_id, ix, iy, iz) DO UPDATE SET log_odds = excluded.log_odds`,
  );
  for (const v of tree.changedLeaves()) ins.run(id, v.ix, v.iy, v.iz, v.logOdds);
}

function rememberSource(db: DB, row: Row, source: string) {
  const sources = new Set<string>(JSON.parse(row.sources) as string[]);
  if (sources.has(source)) return;
  sources.add(source);
  run(db, 'UPDATE occupancy_maps SET sources = ? WHERE id = ?', JSON.stringify([...sources]), row.id);
}

function poseJson(pose: MapPose) {
  return JSON.stringify(pose);
}

function readPose(raw: string): MapPose {
  return JSON.parse(raw) as MapPose;
}

function downsample(points: Point3[], cap: number): Point3[] {
  if (points.length <= cap) return points;
  const step = Math.ceil(points.length / cap);
  const out: Point3[] = [];
  for (let i = 0; i < points.length; i += step) out.push(points[i]);
  return out;
}

function composePose(pose: MapPose, rigid: Rigid): MapPose {
  const origin = applyRigid(rigid, pose);
  const R = rotation(pose);
  const C = rigid.R.map((row) => [
    row[0] * R[0][0] + row[1] * R[1][0] + row[2] * R[2][0],
    row[0] * R[0][1] + row[1] * R[1][1] + row[2] * R[2][1],
    row[0] * R[0][2] + row[1] * R[1][2] + row[2] * R[2][2],
  ]);
  return { x: origin.x, y: origin.y, z: origin.z, yaw: yawOf(C), pitch: pose.pitch, roll: pose.roll };
}

function aircraftFor(db: DB, p: Principal, map: Row, aircraftId: string) {
  const a = getAircraftRow(db, aircraftId);
  if (p.role === 'station') requireStationScope(p, a.station_id);
  if (map.station_id && a.station_id !== map.station_id) throw conflict('aircraft is not at this map\'s station');
  return a;
}

export function createMap(db: DB, p: Principal, input: CreateMapInput) {
  return tx(db, () => {
    let stationId = input.stationId ?? null;
    if (p.role === 'station') {
      if (stationId && stationId !== p.stationId) requireStationScope(p, stationId);
      stationId = p.stationId;
    }
    if (stationId && !one(db, 'SELECT 1 FROM stations WHERE id = ?', stationId)) throw notFound('station');
    if (input.missionId) {
      const m = one(db, 'SELECT station_id FROM missions WHERE id = ?', input.missionId);
      if (!m) throw notFound('mission');
      if (stationId && m.station_id !== stationId) throw conflict('mission is not at this station');
      if (!stationId) stationId = m.station_id;
    }
    const id = randomUUID();
    run(db,
      `INSERT INTO occupancy_maps (id, name, mission_id, station_id, origin_lat, origin_lon, origin_alt_m, resolution_m, sources, created_at)
       VALUES (?,?,?,?,?,?,?,?, '[]', ?)`,
      id, input.name, input.missionId ?? null, stationId, input.originLat, input.originLon, input.originAltM, input.resolutionM, now());
    record(db, actorOf(p), 'map.created', { id, name: input.name, stationId, missionId: input.missionId ?? null });
    return mapView(mapRow(db, id), { occupied: 0, aircraft: [] });
  });
}

export function getMap(db: DB, id: string) {
  const r = mapRow(db, id);
  const occupied = countOccupied(db, id);
  const aircraft = all(db, 'SELECT aircraft_id FROM map_scans WHERE map_id = ? ORDER BY aircraft_id', id).map((a) => a.aircraft_id as string);
  return mapView(r, { occupied, aircraft });
}

export const listMaps = (db: DB, stationId?: string | null) =>
  all(db, 'SELECT * FROM occupancy_maps WHERE (?1 IS NULL OR station_id = ?1) ORDER BY created_at', stationId ?? null).map((r) => mapView(r));

export function queryMap(db: DB, id: string, p: Vec3) {
  const r = mapRow(db, id);
  const [ix, iy, iz] = new OccupancyOctree(r.resolution_m).indexAt(p);
  // The answer depends only on the 2x2x2 block under the point's level 1 cell.
  const [bx, by, bz] = [ix, iy, iz].map((i) => Math.floor(i / 2) * 2);
  const tree = treeOf(r.resolution_m, all(db,
    `SELECT ix, iy, iz, log_odds FROM occupancy_voxels
     WHERE map_id = ? AND ix IN (?, ?) AND iy IN (?, ?) AND iz IN (?, ?)`,
    id, bx, bx + 1, by, by + 1, bz, bz + 1));
  const at = tree.stateAt(p);
  return { ...at, probability: at.logOdds === null ? null : probability(at.logOdds), index: { ix, iy, iz }, level1: tree.stateAtLevel(Math.floor(ix / 2), Math.floor(iy / 2), Math.floor(iz / 2), 1) };
}

export function listVoxels(db: DB, id: string, limit: number) {
  mapRow(db, id);
  return all(db,
    `SELECT ix, iy, iz, log_odds FROM occupancy_voxels WHERE map_id = ? AND log_odds >= 0.4
     ORDER BY log_odds DESC LIMIT ?`, id, safeLimit(limit)).map((r) => ({
    ix: r.ix, iy: r.iy, iz: r.iz, logOdds: r.log_odds, probability: probability(r.log_odds),
  }));
}

export function exportMap(db: DB, id: string, format: 'pcd' | 'ply'): { filename: string; body: string } {
  const r = mapRow(db, id);
  const tree = loadOccupied(db, id, r.resolution_m);
  const points: ExportPoint[] = tree.occupiedLeaves().map((v) => {
    const c = tree.center(v.ix, v.iy, v.iz);
    return { ...c, intensity: probability(v.logOdds) };
  });
  const body = format === 'pcd' ? toPcd(points) : toPly(points);
  return { filename: `${r.name.replace(/[^\w.-]+/g, '_')}.${format}`, body };
}

function storeScan(db: DB, mapId: string, aircraftId: string, pose: MapPose, world: Point3[]) {
  const slim = downsample(world, SCAN_CAP).map((p) => [round3(p.x), round3(p.y), round3(p.z)]);
  run(db,
    `INSERT INTO map_scans (map_id, aircraft_id, points_json, pose_json, updated_at) VALUES (?,?,?,?,?)
     ON CONFLICT(map_id, aircraft_id) DO UPDATE SET points_json = excluded.points_json, pose_json = excluded.pose_json, updated_at = excluded.updated_at`,
    mapId, aircraftId, JSON.stringify(slim), poseJson(pose), now());
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

export function ingestLidar(db: DB, p: Principal, mapId: string, input: {
  aircraftId: string;
  frame: LidarFrame;
  pose: MapPose;
  register: boolean;
  ts?: string;
}) {
  return tx(db, () => {
    const map = mapRow(db, mapId);
    scopeMap(p, map);
    const aircraft = aircraftFor(db, p, map, input.aircraftId);
    const sensor = decodeLidar(input.frame);
    if (!sensor.length) throw badRequest('frame has no points');
    if (sensor.length > 4_000) throw badRequest('frame exceeds 4000 points');
    let pose = input.pose;
    let registration: { fitness: number; converged: boolean; iterations: number } | null = null;
    const prev = one(db, 'SELECT points_json FROM map_scans WHERE map_id = ? AND aircraft_id = ?', mapId, input.aircraftId);
    let world = sensor.map((pt) => {
      const w = transformPoint(pose, pt);
      return { ...w, intensity: pt.intensity };
    });
    if (input.register && prev) {
      const target: Point3[] = (JSON.parse(prev.points_json) as number[][]).map(([x, y, z]) => ({ x, y, z }));
      const fit = icp(world, target, { maxDist: 1.5, minPairs: 8, pointToPlane: true });
      if (fit.pairs >= 8 && fit.fitness < 1) {
        pose = composePose(pose, fit.rigid);
        world = world.map((pt) => ({ ...applyRigid(fit.rigid, pt), intensity: pt.intensity }));
        registration = { fitness: fit.fitness, converged: fit.converged, iterations: fit.iterations };
      }
    }
    const origin: Vec3 = pose;
    const rays = world.filter((pt) => {
      const range = Math.hypot(pt.x - origin.x, pt.y - origin.y, pt.z - origin.z);
      return range >= MIN_RANGE_M && range <= MAX_RANGE_M;
    });
    if (rays.reduce((n, pt) => n + rayCells(origin, pt, map.resolution_m), 0) > MAX_FRAME_VOXELS) {
      throw badRequest(`frame crosses more than ${MAX_FRAME_VOXELS} voxels: send fewer points or use a coarser map resolution`);
    }
    const stored = Number(one(db, 'SELECT COUNT(*) AS n FROM occupancy_voxels WHERE map_id = ?', mapId)!.n);
    if (stored >= MAX_MAP_VOXELS) throw conflict('map is full: start a new map');
    const tree = loadRays(db, mapId, map.resolution_m, origin, rays);
    let inserted = 0;
    for (const pt of rays) inserted += tree.integrateRay(origin, pt, true).updated;
    saveTree(db, mapId, tree);
    storeScan(db, mapId, input.aircraftId, pose, world);
    rememberSource(db, map, `lidar:${input.frame.vendor}:${input.frame.sensorId}`);
    const monitor = noteSensor(db, aircraft, mapId, 'lidar', sensor.length >= 8);
    const llh = enuToLlh(originOf(map), pose);
    return {
      aircraftId: aircraft.id,
      serial: aircraft.serial,
      pose,
      position: llh,
      points: sensor.length,
      rays: inserted,
      occupied: countOccupied(db, mapId),
      registration,
      monitor,
      ts: input.ts ?? now(),
    };
  });
}

function sonarHistory(db: DB, mapId: string, aircraftId: string): Map<string, number[]> {
  const rows = all(db, 'SELECT beam_id, ranges_json FROM sonar_windows WHERE map_id = ? AND aircraft_id = ?', mapId, aircraftId);
  return new Map(rows.map((r) => [r.beam_id as string, JSON.parse(r.ranges_json) as number[]]));
}

const SENSOR_CYCLES = 3;

function noteSensor(db: DB, aircraft: Row, mapId: string, sensor: 'lidar' | 'sonar', healthy: boolean) {
  const row = one(db, 'SELECT countdown, cycle_count FROM sensor_monitors WHERE map_id = ? AND aircraft_id = ? AND sensor = ?',
    mapId, aircraft.id, sensor);
  const prev = row ? { countdown: row.countdown as number, cycleCount: row.cycle_count as number } : freshMonitor(SENSOR_CYCLES);
  const next = checkIn(prev, healthy);
  run(db,
    `INSERT INTO sensor_monitors (map_id, aircraft_id, sensor, countdown, cycle_count) VALUES (?,?,?,?,?)
     ON CONFLICT(map_id, aircraft_id, sensor) DO UPDATE SET countdown = excluded.countdown, cycle_count = excluded.cycle_count`,
    mapId, aircraft.id, sensor, next.state.countdown, next.state.cycleCount);
  if (next.fault) {
    const open = one(db, `SELECT 1 FROM alerts WHERE kind = 'sensor_fault' AND aircraft_id = ? AND acknowledged_at IS NULL`, aircraft.id);
    if (!open) {
      raiseAlert(db, {
        kind: 'sensor_fault', severity: 'warning',
        detail: `aircraft ${aircraft.serial} ${sensor} missed ${SENSOR_CYCLES} check-ins. Advisory only; no reset and no engagement.`,
        aircraftId: aircraft.id, missionId: aircraft.mission_id, stationId: aircraft.station_id,
      });
    }
  }
  return { countdown: next.state.countdown, fault: next.fault };
}

function alertObstacle(db: DB, aircraft: Row, advisory: AvoidanceAdvisory) {
  if (advisory.landing !== 'abort' && advisory.closeQuarters !== 'stop') return;
  const open = one(db,
    `SELECT 1 FROM alerts WHERE kind = 'obstacle_proximity' AND aircraft_id = ? AND acknowledged_at IS NULL`,
    aircraft.id);
  if (open) return;
  const detail = `aircraft ${aircraft.serial} obstacle advisory: landing ${advisory.landing}, close-quarters ${advisory.closeQuarters}, nearest ${advisory.nearestM ?? 'n/a'} m. Navigation only; no engagement.`;
  raiseAlert(db, {
    kind: 'obstacle_proximity', severity: 'warning', detail,
    aircraftId: aircraft.id, missionId: aircraft.mission_id, stationId: aircraft.station_id,
  });
}

export function ingestSonar(db: DB, p: Principal, mapId: string, input: {
  aircraftId: string;
  arrayId: string;
  pose: MapPose;
  beams: SonarBeam[];
  returns: SonarReturn[];
}) {
  return tx(db, () => {
    const map = mapRow(db, mapId);
    scopeMap(p, map);
    const aircraft = aircraftFor(db, p, map, input.aircraftId);
    const { filtered, histories } = filterRig(input.beams, input.returns, sonarHistory(db, mapId, input.aircraftId));
    const byBeam = new Map(input.beams.map((b) => [b.id, b]));
    const ends: Vec3[] = [];
    for (const f of filtered) {
      if (!f.accepted || f.rangeM === null) continue;
      const beam = byBeam.get(f.beamId);
      if (!beam) continue;
      const end = add(input.pose, scale(mul(rotation(input.pose), direction(beam.azimuthRad, beam.elevationRad)), f.rangeM));
      ends.push(end);
    }
    const tree = loadRays(db, mapId, map.resolution_m, input.pose, ends);
    let rays = 0;
    for (const end of ends) rays += tree.integrateRay(input.pose, end, true).updated;
    saveTree(db, mapId, tree);
    for (const [beamId, ranges] of histories) {
      run(db,
        `INSERT INTO sonar_windows (map_id, aircraft_id, beam_id, ranges_json) VALUES (?,?,?,?)
         ON CONFLICT(map_id, aircraft_id, beam_id) DO UPDATE SET ranges_json = excluded.ranges_json`,
        mapId, input.aircraftId, beamId, JSON.stringify(ranges));
    }
    const measured: BeamRange[] = [];
    for (const f of filtered) {
      if (f.rangeM === null) continue;
      const beam = byBeam.get(f.beamId);
      if (!beam) continue;
      measured.push({ id: beam.id, azimuthRad: beam.azimuthRad, elevationRad: beam.elevationRad, rangeM: f.rangeM });
    }
    const advisory = advise(measured);
    run(db,
      `INSERT INTO avoidance_advisories (map_id, aircraft_id, advisory_json, updated_at) VALUES (?,?,?,?)
       ON CONFLICT(map_id, aircraft_id) DO UPDATE SET advisory_json = excluded.advisory_json, updated_at = excluded.updated_at`,
      mapId, input.aircraftId, JSON.stringify(advisory), now());
    const seen = one(db, 'SELECT 1 FROM map_scans WHERE map_id = ? AND aircraft_id = ?', mapId, input.aircraftId);
    if (seen) {
      run(db, 'UPDATE map_scans SET pose_json = ?, updated_at = ? WHERE map_id = ? AND aircraft_id = ?',
        poseJson(input.pose), now(), mapId, input.aircraftId);
    } else {
      run(db, 'INSERT INTO map_scans (map_id, aircraft_id, points_json, pose_json, updated_at) VALUES (?,?,?,?,?)',
        mapId, input.aircraftId, '[]', poseJson(input.pose), now());
    }
    alertObstacle(db, aircraft, advisory);
    const monitor = noteSensor(db, aircraft, mapId, 'sonar', filtered.some((f) => f.accepted));
    rememberSource(db, map, `sonar:${input.arrayId}`);
    return {
      aircraftId: aircraft.id,
      serial: aircraft.serial,
      filtered,
      advisory,
      monitor,
      rays,
      occupied: countOccupied(db, mapId),
    };
  });
}

export function latestAdvisory(db: DB, mapId: string, aircraftId: string): AvoidanceAdvisory | null {
  mapRow(db, mapId);
  getAircraftRow(db, aircraftId);
  const r = one(db, 'SELECT advisory_json FROM avoidance_advisories WHERE map_id = ? AND aircraft_id = ?', mapId, aircraftId);
  return r ? JSON.parse(r.advisory_json) as AvoidanceAdvisory : null;
}

type FuseCell = { cell: [number, number, number]; logOdds: number };

/**
 * Destination cells for the source's occupied voxels, `delta` being the source origin in destination
 * metres. A voxel no larger than a destination cell goes to the cell under its centre. A larger one
 * fills every cell it overlaps, so fusing into a finer map never shrinks an obstacle.
 */
function fuseCells(source: OccupancyOctree, grid: OccupancyOctree, delta: Vec3): FuseCell[] {
  const voxels = source.occupiedLeaves();
  if (source.resolution <= grid.resolution) {
    return voxels.map((v) => ({ cell: grid.indexAt(add(source.center(v.ix, v.iy, v.iz), delta)), logOdds: v.logOdds }));
  }
  // The tolerance keeps rounding error from adding a row of cells on a shared face.
  const EPS = 1e-6;
  const span = (index: number, offset: number) => {
    const lo = index * source.resolution + offset;
    return [Math.floor(lo / grid.resolution + EPS), Math.ceil((lo + source.resolution) / grid.resolution - EPS) - 1];
  };
  const boxes = voxels.map((v) => ({ x: span(v.ix, delta.x), y: span(v.iy, delta.y), z: span(v.iz, delta.z), logOdds: v.logOdds }));
  const size = ([lo, hi]: number[]) => hi - lo + 1;
  if (boxes.reduce((n, b) => n + size(b.x) * size(b.y) * size(b.z), 0) > MAX_FUSE_CELLS) {
    throw badRequest(`fuse would fill more than ${MAX_FUSE_CELLS} cells: use a destination map with a coarser resolution`);
  }
  const cells = new Map<string, FuseCell>();
  for (const b of boxes) {
    for (let x = b.x[0]; x <= b.x[1]; x++) {
      for (let y = b.y[0]; y <= b.y[1]; y++) {
        for (let z = b.z[0]; z <= b.z[1]; z++) {
          const key = `${x},${y},${z}`;
          if (b.logOdds > (cells.get(key)?.logOdds ?? -Infinity)) cells.set(key, { cell: [x, y, z], logOdds: b.logOdds });
        }
      }
    }
  }
  return [...cells.values()];
}

export function fuseMaps(db: DB, p: Principal, destId: string, sourceId: string) {
  return tx(db, () => {
    if (destId === sourceId) throw badRequest('cannot fuse a map into itself');
    const dest = mapRow(db, destId);
    const source = mapRow(db, sourceId);
    scopeMap(p, dest);
    if (p.role === 'station') scopeMap(p, source);
    const srcTree = loadOccupied(db, sourceId, source.resolution_m);
    const delta = llhDeltaEnu(originOf(dest), originOf(source));
    const incoming = fuseCells(srcTree, new OccupancyOctree(dest.resolution_m), delta);
    const dstTree = loadBox(db, destId, dest.resolution_m, incoming.map((v) => v.cell));
    for (const v of incoming) dstTree.mergeVoxel(...v.cell, v.logOdds);
    const merged = incoming.length;
    saveTree(db, destId, dstTree);
    const sources = new Set<string>([...JSON.parse(dest.sources) as string[], ...JSON.parse(source.sources) as string[], `fuse:${sourceId}`]);
    run(db, 'UPDATE occupancy_maps SET sources = ? WHERE id = ?', JSON.stringify([...sources]), destId);
    record(db, actorOf(p), 'map.fused', { destId, sourceId, occupiedCells: merged });
    return getMap(db, destId);
  });
}

function bundleFor(db: DB, id: string): FeedBundle {
  const map = mapRow(db, id);
  const tree = loadOccupied(db, id, map.resolution_m);
  const voxels = tree.occupiedLeaves().map((v) => ({ ...v, center: tree.center(v.ix, v.iy, v.iz) }));
  const clusters = clusterOccupied(voxels, Math.max(CLUSTER_M, map.resolution_m));
  const scans = all(db, 'SELECT aircraft_id, pose_json, updated_at FROM map_scans WHERE map_id = ?', id);
  const ownship = scans.map((s) => {
    const aircraft = getAircraftRow(db, s.aircraft_id);
    return { callsign: aircraft.serial as string, position: readPose(s.pose_json), time: s.updated_at as string };
  });
  return buildFeeds({
    mapId: id,
    origin: originOf(map),
    resolutionM: map.resolution_m,
    clusters,
    ownship,
    sources: JSON.parse(map.sources) as string[],
    time: now(),
  });
}

export function landingSite(db: DB, id: string, near: { x: number; y: number; z: number } | null): LandingAdvisory {
  const map = mapRow(db, id);
  const tree = loadOccupied(db, id, map.resolution_m);
  const points = tree.occupiedLeaves().map((v) => tree.center(v.ix, v.iy, v.iz));
  return selectLandingSite(points, near);
}

/** CCSDS telemetry packet for the current map. Command bit is clear. */
export function mapPacket(db: DB, id: string): { hex: string; apid: number; command: false; octets: number } {
  const map = mapRow(db, id);
  const occupied = countOccupied(db, id);
  const payload = Buffer.from(`POLLEN map ${id} occupied=${occupied}`, 'utf8');
  const seq = occupied & 0x3fff;
  const packet = encodeSpacePacket({
    version: 0, command: false, secondaryHeader: false, apid: POLLEN_MAP_APID,
    sequenceFlags: SEG_UNSEGMENTED, sequenceCount: seq, payload,
  });
  return { hex: packet.toString('hex'), apid: POLLEN_MAP_APID, command: false, octets: packet.length };
}

/** Local MCAP log of the feed bundle. No network, no credentials, no tasking. */
export function mapMcap(db: DB, id: string): Buffer {
  mapRow(db, id);
  const bundle = bundleFor(db, id);
  const slim = {
    reports: bundle.reports.map((r) => ({ kind: r.kind, affiliation: r.affiliation ?? null, source: r.source })),
    observations: bundle.argusObservations.length,
    advisoryOnly: true,
  };
  return writeMcap({ topic: 'pollen/feeds', json: JSON.stringify(slim), logTimeNs: BigInt(Date.now()) * 1_000_000n });
}

export function mapFeeds(db: DB, id: string): FeedBundle {
  mapRow(db, id);
  return bundleFor(db, id);
}

export function publishMap(db: DB, p: Principal, id: string, target: PublishTarget) {
  const row = mapRow(db, id);
  scopeMap(p, row);
  const bundle = bundleFor(db, id);
  return publishBundle(target, bundle).then((sent) => tx(db, () => {
    const pubId = randomUUID();
    run(db,
      'INSERT INTO map_publications (id, map_id, created_at, payload_json, delivery) VALUES (?,?,?,?,?)',
      pubId, id, now(), JSON.stringify(bundle), sent.delivery);
    record(db, actorOf(p), 'map.published', {
      id: pubId,
      mapId: id,
      delivery: sent.delivery,
      reports: bundle.reports.length,
      observations: bundle.argusObservations.length,
      // Kinds are position and contact only. Recorded so a review can see no tasking was sent.
      kinds: [...new Set(bundle.reports.map((r) => r.kind))],
    });
    return { id: pubId, delivery: sent.delivery, results: sent.results, bundle };
  }));
}
