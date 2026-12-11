/**
 * Which POLLEN(TM) aircraft is which PX4 vehicle.
 *
 * Binding is an operator or commander action. It does not arm or launch anything.
 * Endpoints stay on loopback unless the process was started with FP_PX4_ALLOW_REMOTE=1;
 * a caller cannot widen that.
 */
import { randomUUID } from 'node:crypto';
import { type DB, all, one, run, now, tx } from '../db.ts';
import { record } from '../ledger.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { getAircraftRow } from '../domain/fleet.ts';
import type { Px4Bridge, VehicleSnapshot } from './bridge.ts';

export interface Endpoint {
  mode: 'udpin' | 'udpout';
  host: string;
  port: number;
  /** Canonical form stored in the database, so the same port cannot be bound twice under two spellings. */
  endpoint: string;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost']);

export function parseEndpoint(raw: string, allowRemote: boolean): Endpoint {
  const match = /^(udpin|udpout):\/\/([^/:@\s]+):(\d+)$/.exec(raw.trim());
  if (!match) throw badRequest('endpoint must be udpin://host:port or udpout://host:port');
  const mode = match[1] as 'udpin' | 'udpout';
  let host = match[2];
  const port = Number(match[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw badRequest('port must be 1..65535');
  if (!/^[A-Za-z0-9._-]+$/.test(host)) throw badRequest('endpoint host is not a hostname or IPv4 address');
  const loopback = LOOPBACK.has(host);
  if (!allowRemote && !loopback) throw badRequest('remote PX4 endpoints require FP_PX4_ALLOW_REMOTE=1');
  if (!allowRemote && mode === 'udpin' && host !== '127.0.0.1' && host !== 'localhost') {
    throw badRequest('remote PX4 endpoints require FP_PX4_ALLOW_REMOTE=1');
  }
  // 0.0.0.0 listens on every interface. Treat that as remote even though it is not a destination.
  if (host === '0.0.0.0' && !allowRemote) throw badRequest('binding all interfaces requires FP_PX4_ALLOW_REMOTE=1');
  if (host === 'localhost') host = '127.0.0.1';
  return { mode, host, port, endpoint: `${mode}://${host}:${port}` };
}

export interface Px4Link {
  id: string;
  aircraftId: string;
  stationId: string | null;
  endpoint: string;
  mode: 'udpin' | 'udpout';
  host: string;
  port: number;
  systemId: number | null;
  createdBy: string;
  createdAt: string;
}

function toLink(row: { [k: string]: any }): Px4Link | null {
  let parsed: Endpoint;
  try {
    parsed = parseEndpoint(row.endpoint, true);
  } catch {
    return null;
  }
  return {
    id: row.id,
    aircraftId: row.aircraft_id,
    stationId: row.station_id ?? null,
    endpoint: parsed.endpoint,
    mode: parsed.mode,
    host: parsed.host,
    port: parsed.port,
    systemId: row.system_id == null ? null : Number(row.system_id),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export function listPx4Links(db: DB): Px4Link[] {
  return all(db, `SELECT l.*, a.station_id FROM px4_links l JOIN aircraft a ON a.id = l.aircraft_id ORDER BY l.created_at`)
    .map(toLink)
    .filter((l): l is Px4Link => l != null);
}

export function createPx4Link(db: DB, actor: string, input: { aircraftId: string; endpoint: string; systemId?: number }, allowRemote: boolean) {
  const ep = parseEndpoint(input.endpoint, allowRemote);
  if (input.systemId != null && (!Number.isInteger(input.systemId) || input.systemId < 1 || input.systemId > 254)) {
    throw badRequest('systemId must be 1..254');
  }
  const systemId = input.systemId ?? null;
  return tx(db, () => {
    const aircraft = getAircraftRow(db, input.aircraftId);
    if (one(db, 'SELECT 1 FROM px4_links WHERE aircraft_id = ?', input.aircraftId)) throw conflict('aircraft already has a px4 link');
    const sameEndpoint = all(db, 'SELECT system_id FROM px4_links WHERE endpoint = ?', ep.endpoint);
    if (systemId == null && sameEndpoint.length > 0) throw conflict('that endpoint already has a link; set distinct system ids to share it');
    if (systemId != null && sameEndpoint.some((r) => r.system_id == null || Number(r.system_id) === systemId)) {
      throw conflict('that endpoint already accepts this system id');
    }
    const id = randomUUID();
    run(db, 'INSERT INTO px4_links (id, aircraft_id, endpoint, system_id, created_by, created_at) VALUES (?,?,?,?,?,?)',
      id, input.aircraftId, ep.endpoint, systemId, actor, now());
    record(db, actor, 'px4.link_created', { id, aircraftId: input.aircraftId, stationId: aircraft.station_id, endpoint: ep.endpoint, systemId });
    const link = listPx4Links(db).find((l) => l.id === id);
    if (!link) throw conflict('px4 link was not stored');
    return linkView(link, null);
  });
}

export function removePx4Link(db: DB, actor: string, id: string) {
  return tx(db, () => {
    const row = one(db, `SELECT l.*, a.station_id FROM px4_links l JOIN aircraft a ON a.id = l.aircraft_id WHERE l.id = ?`, id);
    if (!row) throw notFound('px4 link');
    run(db, 'DELETE FROM px4_links WHERE id = ?', id);
    record(db, actor, 'px4.link_removed', { id, aircraftId: row.aircraft_id, stationId: row.station_id, endpoint: row.endpoint, systemId: row.system_id });
  });
}

export interface Px4Status {
  enabled: boolean;
  allowRemote: boolean;
  links: ReturnType<typeof linkView>[];
}

function linkView(link: Px4Link, live: VehicleSnapshot | null) {
  return {
    id: link.id,
    aircraftId: link.aircraftId,
    stationId: link.stationId,
    endpoint: link.endpoint,
    systemId: link.systemId,
    createdBy: link.createdBy,
    createdAt: link.createdAt,
    live: live ? {
      observedSystemId: live.observedSystemId,
      peer: live.peer,
      lastHeartbeatAt: live.lastHeartbeatAt,
      batteryPct: live.batteryPct,
      position: live.position,
    } : null,
  };
}

export function px4Status(db: DB, opts: { allowRemote: boolean; bridge: Px4Bridge | null }): Px4Status {
  const live = new Map((opts.bridge?.snapshot() ?? []).map((v) => [v.linkId, v]));
  return {
    enabled: opts.bridge != null,
    allowRemote: opts.allowRemote,
    links: listPx4Links(db).map((l) => linkView(l, live.get(l.id) ?? null)),
  };
}
