/**
 * Fleet position reports for the ODIN command picture.
 *
 * Every report is an ownship `position` (Flower callsign or POLLEN serial).
 * Decision-raising kinds are not produced. Publishing does not approve a
 * mission, move an aircraft, or task an engagement. ODIN updates an own
 * asset only when that callsign already exists on the picture.
 */

import { randomUUID } from 'node:crypto';
import { type DB, all, run, now, tx } from '../db.ts';
import { record } from '../ledger.ts';
import { type Principal, actorOf } from '../auth.ts';
import { forbidden } from '../errors.ts';
import { DETAIL_MAX, ODIN_SOURCE, type ExternalReport } from '../mapping/feeds.ts';
import { postDocument, type PublishTarget } from '../mapping/publish.ts';

/** Kinds that open an ODIN decision on their own. Fleet reporting never uses them. */
export const DECISION_KINDS = ['casevac-request', 'resupply-request', 'comms-degraded'] as const;

const clip = (s: string) => s.length <= DETAIL_MAX ? s : s.slice(0, DETAIL_MAX);

export function fleetPositionReports(db: DB, p: Principal, time = now()): ExternalReport[] {
  if (p.role === 'station' && !p.stationId) throw forbidden('station key is not bound to a Flower');
  const stationId = p.role === 'station' ? p.stationId : null;
  const reports: ExternalReport[] = [];
  const stations = all(db,
    `SELECT callsign, lat, lon, status FROM stations WHERE (?1 IS NULL OR id = ?1) ORDER BY callsign`,
    stationId);
  for (const s of stations) {
    reports.push({
      source: ODIN_SOURCE,
      kind: 'position',
      lat: s.lat,
      lon: s.lon,
      callsign: s.callsign,
      confidence: 0.9,
      affiliation: 'friendly',
      time,
      detail: clip(`Flower ${s.callsign} ${s.status}`),
      sourceRef: `station:${s.callsign}`,
    });
  }
  // A report's time is when its position was taken. last_seen_at is not that: docking and status reports
  // refresh it. A launch clears last_fix_at, so until the new flight reports, telemetry history dates it.
  const aircraft = all(db,
    `SELECT serial, last_lat, last_lon, state,
       COALESCE(last_fix_at, (SELECT MIN(MAX(t.ts), ?2) FROM telemetry t WHERE t.aircraft_id = aircraft.id)) AS fix_at
     FROM aircraft
     WHERE last_lat IS NOT NULL AND last_lon IS NOT NULL AND (?1 IS NULL OR station_id = ?1)
     ORDER BY serial`,
    stationId, time);
  for (const a of aircraft) {
    // Age unknown (history pruned): leave it out rather than present it as current.
    if (!a.fix_at) continue;
    reports.push({
      source: ODIN_SOURCE,
      kind: 'position',
      lat: a.last_lat,
      lon: a.last_lon,
      callsign: a.serial,
      confidence: 0.9,
      affiliation: 'friendly',
      time: a.fix_at,
      detail: clip(`POLLEN ${a.serial} ${a.state}`),
      sourceRef: `aircraft:${a.serial}`,
    });
  }
  if (reports.some((r) => r.kind !== 'position' || (DECISION_KINDS as readonly string[]).includes(r.kind))) {
    throw new Error('fleet report may only contain ownship position reports');
  }
  return reports;
}

export async function publishFleetReport(db: DB, p: Principal, target: PublishTarget, time = now()) {
  const reports = fleetPositionReports(db, p, time);
  const sent = await postDocument(target.feedUrl, target.feedToken, { reports });
  const id = randomUUID();
  tx(db, () => {
    run(db,
      `INSERT INTO external_deliveries (id, channel, ref_id, created_at, payload_json, delivery) VALUES (?,?,?,?,?,?)`,
      id, 'odin-fleet', null, now(), JSON.stringify({ reports }), sent.delivery);
    record(db, actorOf(p), 'fleet_report.published', { id, reports: reports.length, delivery: sent.delivery });
  });
  return { id, delivery: sent.delivery, httpStatus: sent.status, reports: reports.length };
}
