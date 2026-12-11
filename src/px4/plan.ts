/**
 * Turns one already-verified station command into PX4 actions for a single aircraft.
 *
 * This is the safety gate for the air link. The bridge sends only the actions returned
 * here. It does not arm, take off, upload a mission, return or land for any other reason.
 * Launch still requires an active mission (approved by a different commander, then launched).
 * Waypoints are the aircraft's assigned cells, clamped to the approved altitude band, and
 * refused if one sits outside the area or inside a no-go zone.
 */
import type { CommandKind } from '../commands.ts';
import type { VerifyResult } from '../commands.ts';
import { type LonLat, type Ring, pointInRing } from '../geo.ts';

/** PX4 mission storage is finite; refuse rather than silently drop the tail of a task. */
export const MAX_WAYPOINTS = 200;

export interface PlanInput {
  kind: CommandKind;
  missionId: string | null;
  verify: VerifyResult;
  linked: boolean;
  /** A heartbeat (or other check-in) has been seen recently on this aircraft's link. */
  online: boolean;
  aircraft: { state: string; missionId: string | null };
  mission: { status: string; minAltM: number; maxAltM: number; area: Ring; noGo: Ring[] } | null;
  station: { lat: number; lon: number } | null;
  /** Cell centres assigned to this aircraft, in cell order. */
  cells: { lat: number; lon: number }[];
  launchSent: boolean;
  launchRejected: boolean;
}

export type Px4Action =
  | { op: 'set_home'; lat: number; lon: number; altM: number }
  | { op: 'arm' }
  | { op: 'takeoff'; altM: number }
  | { op: 'rtl' }
  | { op: 'land' }
  | { op: 'upload'; items: { lat: number; lon: number; altM: number }[] }
  | { op: 'start_mission' };

export type PlanResult =
  | { disposition: 'send'; actions: Px4Action[] }
  | { disposition: 'defer'; reason: string }
  | { disposition: 'reject'; reason: string };

export function planPx4Actions(input: PlanInput): PlanResult {
  // Signature, station, counter and expiry are the same checks a Flower(TM) runs.
  // An expired command is rejected even when the vehicle was never linked, so it cannot fly later.
  if (!input.verify.ok) return { disposition: 'reject', reason: input.verify.reason };
  if (!input.linked) return { disposition: 'defer', reason: 'no px4 link' };
  if (!input.online) return { disposition: 'defer', reason: 'vehicle has not checked in' };

  switch (input.kind) {
    case 'launch': return planLaunch(input);
    case 'task': return planTask(input);
    case 'return':
    case 'recall': return planHome(input, 'rtl');
    case 'abort': return planHome(input, 'land');
    default: return { disposition: 'reject', reason: `unsupported command ${input.kind}` };
  }
}

function planLaunch(input: PlanInput): PlanResult {
  if (!input.mission || input.mission.status !== 'active') return { disposition: 'reject', reason: 'mission is not active' };
  if (!input.station) return { disposition: 'reject', reason: 'station missing' };
  if (input.aircraft.missionId !== input.missionId) return { disposition: 'reject', reason: 'aircraft is not on this mission' };
  if (input.aircraft.state !== 'launching') return { disposition: 'reject', reason: `aircraft is ${input.aircraft.state}` };
  // Cruise and takeoff use the bottom of the approved band, never an altitude invented here.
  return {
    disposition: 'send',
    actions: [
      { op: 'set_home', lat: input.station.lat, lon: input.station.lon, altM: 0 },
      { op: 'arm' },
      { op: 'takeoff', altM: input.mission.minAltM },
    ],
  };
}

function planTask(input: PlanInput): PlanResult {
  if (!input.mission || input.mission.status !== 'active') return { disposition: 'reject', reason: 'mission is not active' };
  if (input.aircraft.missionId !== input.missionId) return { disposition: 'reject', reason: 'aircraft is not on this mission' };
  if (input.aircraft.state !== 'launching' && input.aircraft.state !== 'airborne') {
    return { disposition: 'reject', reason: `aircraft is ${input.aircraft.state}` };
  }
  if (input.launchRejected) return { disposition: 'reject', reason: 'launch was not accepted' };
  if (!input.launchSent) return { disposition: 'defer', reason: 'launch not sent yet' };
  if (input.cells.length === 0) return { disposition: 'reject', reason: 'no assigned cells' };
  if (input.cells.length > MAX_WAYPOINTS) {
    return { disposition: 'reject', reason: `too many waypoints (${input.cells.length} > ${MAX_WAYPOINTS})` };
  }
  const alt = input.mission.minAltM;
  if (!(alt < input.mission.maxAltM)) return { disposition: 'reject', reason: 'altitude band is empty' };
  for (const c of input.cells) {
    const at: LonLat = [c.lon, c.lat];
    if (!pointInRing(at, input.mission.area)) return { disposition: 'reject', reason: 'waypoint outside the approved area' };
    if (input.mission.noGo.some((zone) => pointInRing(at, zone))) return { disposition: 'reject', reason: 'waypoint inside a no-go zone' };
  }
  return {
    disposition: 'send',
    actions: [
      { op: 'upload', items: input.cells.map((c) => ({ lat: c.lat, lon: c.lon, altM: alt })) },
      { op: 'start_mission' },
    ],
  };
}

/** Recall and return go home (RTL). Abort lands in place: it is the stop, not a transit. */
function planHome(input: PlanInput, op: 'rtl' | 'land'): PlanResult {
  if (input.aircraft.state !== 'returning') return { disposition: 'reject', reason: `aircraft is ${input.aircraft.state}` };
  return { disposition: 'send', actions: [{ op }] };
}
