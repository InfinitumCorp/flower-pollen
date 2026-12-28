import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { type DB, one, persistCommands, tx } from './db.ts';
import { HttpError, badRequest, forbidden, notFound } from './errors.ts';
import { OntologyRegistry, OntologyValidationError } from './ontology.ts';
import { projectProductData, seedOntology } from './ontology-seed.ts';
import { ontologyToolDescriptors } from './ontology-tools.ts';
import * as ledger from './ledger.ts';
import { type LedgerEvent, subscribe } from './events.ts';
import type { TLSSocket } from 'node:tls';
import type { X509Certificate } from 'node:crypto';
import { type Signer, ackCommand, attachSigner, listCommands, signerFor } from './commands.ts';
import { PROTOBUF_CONTENT_TYPE, decodeTelemetryBatch } from './proto.ts';
import { authenticateCert, listDeviceCerts, registerDeviceCert, revokeDeviceCert } from './pki.ts';
import {
  type Principal, ROLES, actorOf, authenticate, createApiKey, listApiKeys, requireRole, requireStationScope, revokeApiKey,
  rotateApiKey,
} from './auth.ts';
import * as fleet from './domain/fleet.ts';
import * as missions from './domain/missions.ts';
import { createPx4Link, px4Status, removePx4Link } from './px4/links.ts';
import type { Px4Bridge } from './px4/bridge.ts';
import { AuthThrottle, type ThrottleOptions } from './throttle.ts';
import * as maps from './domain/maps.ts';
import * as tasking from './domain/tasking.ts';
import * as reports from './domain/reports.ts';
import { releaseView } from './release.ts';
import type { PublishTarget } from './mapping/publish.ts';

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

// ---------- Schemas ----------

const lonLat = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);
const ring = z.array(lonLat).min(3).max(500);
const uuid = z.string().uuid();
const sha = z.string().regex(/^[a-f0-9]{64}$/, 'lowercase hex sha256');
const pct = z.number().min(0).max(100);
// JSON such as 1e999 parses to Infinity, which plain z.number() accepts.
const finite = z.number().finite();
const coord = z.coerce.number().finite();

const StationBody = z.object({
  callsign: z.string().min(1).max(64),
  kind: z.enum(['fixed', 'portable']),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  bayCount: z.number().int().min(1).max(1024),
});
const MissionBody = z.object({
  name: z.string().min(1).max(120),
  stationId: uuid,
  area: ring,
  noGo: z.array(ring).max(100).default([]),
  minAltM: z.number().min(0).max(500),
  maxAltM: z.number().min(1).max(500),
  maxDurationS: z.number().int().min(60).max(24 * 3600),
  cellSizeM: z.number().min(10).max(5000).default(100),
  requestedAircraft: z.number().int().min(1).max(500),
});
const Telemetry = z.object({
  points: z.array(z.object({
    aircraftId: uuid,
    ts: z.string().datetime().optional(),
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
    altM: z.number().min(-100).max(10_000),
    batteryPct: pct,
  })).min(1).max(5000),
});
const Reason = z.object({ reason: z.string().min(1).max(500) });

const params = <T extends z.ZodRawShape>(shape: T) => z.object(shape);
const IdParam = params({ id: uuid });

export interface AppOptions {
  logger?: boolean;
  /**
   * Per-client lockout after repeated bad API keys (default: 20 failures per minute, then a 1 min
   * lockout that doubles up to 1 h). Pass an AuthThrottle to share/inspect it, or false to disable.
   */
  authThrottle?: AuthThrottle | Partial<ThrottleOptions> | false;
  /** Keep-alive interval for /v1/events; the caller's key is re-checked on each tick. */
  sseHeartbeatMs?: number;
  /**
   * Most bytes /v1/events may hold in memory for one client (default 4 MiB). A live stream that goes
   * over is dropped and a replay is cut short; either way the client resumes with Last-Event-ID.
   */
  sseMaxBufferedBytes?: number;
  /** Ed25519 key for signing station commands; an ephemeral key is generated if omitted. */
  signer?: Signer;
  /** Internal CA that issues station client certificates (enables /v1/device-certs and mTLS auth). */
  ca?: X509Certificate;
  /** Serve HTTPS (Node TLS options). Use requestCert: true to accept station client certificates. */
  https?: Record<string, unknown>;
  /**
   * PX4 link policy. `allowRemote` is fixed at process start (FP_PX4_ALLOW_REMOTE).
   * `bridge` is set when FP_PX4_ENABLED=1; the same object is mutated once the sockets are up.
   */
  px4?: { allowRemote: boolean; bridge: Px4Bridge | null };
  /**
   * Where map feeds are posted. Omit to read FP_ODIN_FEED_URL, FP_ODIN_FEED_TOKEN,
   * FP_ARGUS_OBSERVE_URL, FP_ARGUS_OBSERVE_TOKEN and FP_ODIN_MAP_URL. Pass an object (even empty) to ignore the environment.
   */
  odin?: PublishTarget;
  /**
   * Where a survey-task status document is posted. Omit to read FP_ARGUS_TASK_STATUS_URL
   * and FP_ARGUS_TASK_STATUS_TOKEN. Pass an object (even empty) to ignore the environment.
   * The request body cannot set this URL.
   */
  taskStatus?: { url?: string; token?: string };
  /**
   * Ontology registry (semantic layer). Pass a file-backed registry to persist it; when omitted
   * an in-memory registry is created and seeded with the product domain definitions.
   */
  ontology?: OntologyRegistry;
}

const MAX_REPLAY = 10_000;
const MAX_SSE_BUFFERED_BYTES = 4 * 1024 * 1024;

/**
 * Which Flower(TM) an event belongs to, for scoping station subscriptions.
 * `undefined` = never shown to stations (e.g. key management); `null` = fleet-wide, not station-specific.
 */
function eventStation(db: DB, e: LedgerEvent): string | null | undefined {
  if (e.type.startsWith('api_key.')) return undefined;
  let p = e.payload ?? {};
  // Some entries name only a row; take the owner from that row.
  if (e.type === 'map.fused' || e.type === 'map.published') {
    p = { stationId: one(db, 'SELECT station_id FROM occupancy_maps WHERE id = ?', p.destId ?? p.mapId)?.station_id };
  } else if (e.type === 'survey_task.notified') {
    p = { stationId: one(db, 'SELECT station_id FROM survey_tasks WHERE id = ?', p.id)?.station_id };
  } else if (e.type === 'alert.acknowledged') {
    const a = one(db, 'SELECT station_id, mission_id, aircraft_id FROM alerts WHERE id = ?', p.id);
    p = { stationId: a?.station_id, missionId: a?.mission_id, aircraftId: a?.aircraft_id };
  }
  if (typeof p.stationId === 'string') return p.stationId;
  if (e.type.startsWith('station.')) return p.id;
  const missionId = p.missionId ?? (e.type.startsWith('mission.') ? p.id : null);
  if (missionId) return (one(db, 'SELECT station_id FROM missions WHERE id = ?', missionId)?.station_id as string) ?? null;
  const aircraftId = p.aircraftId ?? (e.type.startsWith('aircraft.') ? p.id : null);
  if (aircraftId) return (one(db, 'SELECT station_id FROM aircraft WHERE id = ?', aircraftId)?.station_id as string) ?? null;
  return null;
}

export function buildApp(db: DB, opts: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 4 * 1024 * 1024, ...(opts.https ? { https: opts.https as any } : {}) }) as unknown as FastifyInstance;
  if (opts.signer) attachSigner(db, opts.signer);
  const px4 = opts.px4 ?? { allowRemote: false, bridge: null };
  const ca = opts.ca ?? null;
  const odin: PublishTarget = opts.odin ?? {
    feedUrl: process.env.FP_ODIN_FEED_URL,
    feedToken: process.env.FP_ODIN_FEED_TOKEN,
    argusUrl: process.env.FP_ARGUS_OBSERVE_URL,
    argusToken: process.env.FP_ARGUS_OBSERVE_TOKEN,
    mapUrl: process.env.FP_ODIN_MAP_URL,
  };
  const taskStatus = opts.taskStatus ?? {
    url: process.env.FP_ARGUS_TASK_STATUS_URL,
    token: process.env.FP_ARGUS_TASK_STATUS_TOKEN,
  };
  // Ontology: product object/link/metric/action definitions, registered on every build (idempotent).
  const ontology = opts.ontology ?? new OntologyRegistry(':memory:');
  seedOntology(ontology);

  /** Fingerprint of a CA-verified client certificate on this connection, if any. */
  const peerFingerprint = (req: FastifyRequest): string | undefined => {
    const sock = req.raw.socket as TLSSocket;
    if (!sock || typeof sock.getPeerCertificate !== 'function' || !sock.authorized) return undefined;
    return sock.getPeerCertificate()?.fingerprint256 || undefined;
  };
  /** Re-checks a principal for long-lived connections (key or cert may since have been revoked). */
  const stillValid = (p: Principal, key: string | undefined) =>
    p.id.startsWith('cert:') ? !!authenticateCert(db, p.id.slice(5)) : !!authenticate(db, key);

  app.decorateRequest('principal', null);
  app.addContentTypeParser(PROTOBUF_CONTENT_TYPE, { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  const throttle = opts.authThrottle === false ? null
    : opts.authThrottle instanceof AuthThrottle ? opts.authThrottle
    : new AuthThrottle(opts.authThrottle ?? {});
  app.addHook('onRequest', async (req, reply) => {
    const key = req.headers['x-api-key'];
    if (key === undefined) {
      req.principal = authenticateCert(db, peerFingerprint(req));
      return;
    }
    // An API key wins when both are presented; otherwise a registered client certificate.
    if (throttle) {
      const waitMs = throttle.retryAfterMs(req.ip);
      if (waitMs > 0) {
        return reply.code(429).header('retry-after', String(Math.ceil(waitMs / 1000)))
          .send({ error: 'too_many_requests', message: 'too many invalid API keys from this client; retry later' });
      }
    }
    req.principal = typeof key === 'string' ? authenticate(db, key) : null;
    if (throttle) {
      if (req.principal) throttle.succeed(req.ip);
      else if (throttle.fail(req.ip) > 0) req.log.warn({ ip: req.ip }, 'auth throttle: client locked out after repeated invalid API keys');
    }
  });

  // Every /v1 route needs a principal. Refuse here, before Fastify reads and parses a body (up to 4 MB).
  // Matched on the route pattern, not the raw URL, so URL encoding cannot skip it; roles are checked per route.
  app.addHook('onRequest', async (req) => {
    if (req.routeOptions.url?.startsWith('/v1/')) requireRole(req.principal, ...ROLES);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'validation_failed', issues: err.issues });
    }
    if (err instanceof OntologyValidationError) {
      return reply.status(400).send({ error: 'ontology_validation_failed', message: err.message, problems: err.problems });
    }
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.code, message: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    req.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'internal error' });
  });

  const who = (req: FastifyRequest, ...roles: Parameters<typeof requireRole>[1][]) => requireRole(req.principal, ...roles);
  // Read access for people and for the OpenClaw agent role (which can read everything a person can, minus keys, certs and ledger).
  const READERS = ['commander', 'operator', 'auditor', 'agent'] as const;

  // ---- Health ----
  // Cheap liveness only: a full chain check is O(ledger) and lives at /v1/ledger/verify (authenticated).
  app.get('/health', async () => {
    one(db, 'SELECT 1');
    return { ok: true, service: 'flower-pollen' };
  });
  // Version and which integrations are configured. Booleans only: no URLs and no tokens.
  app.get('/v1/release', async (req) => {
    who(req, ...ROLES);
    return releaseView({
      px4Enabled: !!px4.bridge,
      odinFeed: !!odin.feedUrl,
      argusObserve: !!odin.argusUrl,
      argusTaskStatus: !!taskStatus.url,
    });
  });

  // ---- API keys ----
  app.post('/v1/keys', async (req, reply) => {
    const p = who(req, 'commander');
    const b = z.object({ name: z.string().min(1).max(64), role: z.enum(ROLES as [string, ...string[]]),
      stationId: uuid.optional() }).parse(req.body);
    if (b.stationId) fleet.getStationRow(db, b.stationId);
    reply.status(201);
    return tx(db, () => createApiKey(db, actorOf(p), b.name, b.role as Principal['role'], b.stationId ?? null));
  });
  app.get('/v1/keys', async (req) => { who(req, 'commander'); return listApiKeys(db); });
  app.delete('/v1/keys/:id', async (req, reply) => {
    const p = who(req, 'commander');
    tx(db, () => revokeApiKey(db, actorOf(p), IdParam.parse(req.params).id));
    return reply.status(204).send();
  });
  app.post('/v1/keys/:id/rotate', async (req) => {
    const p = who(req, 'commander');
    return rotateApiKey(db, actorOf(p), IdParam.parse(req.params).id);
  });
  app.get('/v1/me', async (req) => who(req, ...ROLES));
  /** Any key can rotate itself, e.g. a Flower(TM) on a schedule. The old key stops working immediately. */
  app.post('/v1/me/rotate', async (req) => {
    const p = who(req, ...ROLES);
    return rotateApiKey(db, actorOf(p), p.id);
  });

  // ---- Live events (SSE) ----
  // Streams are hijacked, so Fastify does not end them itself and app.close() would wait on them forever.
  const openStreams = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const end of openStreams) end();
  });
  // Every ledger entry, published after commit. `id:` is the ledger seq, so clients resume with
  // Last-Event-ID and receive what they missed. Station keys only see their own Flower(TM).
  app.get('/v1/events', async (req, reply) => {
    const p = who(req, ...ROLES);
    const q = z.object({ types: z.string().max(500).optional() }).parse(req.query);
    const prefixes = q.types?.split(',').map((s) => s.trim()).filter(Boolean);
    const lastId = z.coerce.number().int().min(0).catch(0).parse(req.headers['last-event-id'] ?? 0);
    const key = req.headers['x-api-key'] as string | undefined;

    const visible = (e: LedgerEvent) =>
      (!prefixes || prefixes.some((t) => e.type.startsWith(t))) &&
      (p.role !== 'station' || eventStation(db, e) === p.stationId);

    reply.hijack();
    const res = reply.raw;
    const maxBuffered = opts.sseMaxBufferedBytes ?? MAX_SSE_BUFFERED_BYTES;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'close', // the socket is not reused, so ending the stream also frees it
      'x-accel-buffering': 'no',
    });
    const send = (e: LedgerEvent) => res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.write(': connected\n\n');

    // Replay and subscribe in one synchronous block so no event can slip between them.
    let cursor = lastId;
    if (lastId > 0) {
      let replayed = 0;
      const full = () => replayed >= MAX_REPLAY || res.writableLength > maxBuffered;
      for (let page = ledger.list(db, cursor, 1000); page.length && !full(); page = ledger.list(db, cursor, 1000)) {
        for (const e of page) {
          cursor = e.seq;
          replayed++;
          if (visible(e)) send(e);
          if (full()) break;
        }
      }
      // More missed events than one replay allows: tell the client where we stopped (the `id:` moves
      // its Last-Event-ID past events it could not see) and close, so it reconnects for the next batch.
      if (ledger.list(db, cursor, 1).length) {
        res.end(`id: ${cursor}\nevent: replay_truncated\ndata: ${JSON.stringify({ resumeAfter: cursor })}\n\n`);
        return;
      }
    }
    const unsubscribe = subscribe((e) => {
      if (e.seq <= cursor) return;
      cursor = e.seq;
      if (!visible(e)) return;
      send(e);
      // The client is not keeping up. end() would keep the backlog in memory, so drop the connection.
      if (res.writableLength > maxBuffered) {
        res.destroy();
        close();
      }
    });
    const heartbeat = setInterval(() => {
      if (!stillValid(p, key)) return close(); // key/cert revoked or rotated
      res.write(': ping\n\n');
    }, opts.sseHeartbeatMs ?? 15_000);
    const close = () => {
      openStreams.delete(close);
      clearInterval(heartbeat);
      unsubscribe();
      if (!res.writableEnded && !res.destroyed) res.end();
    };
    openStreams.add(close);
    req.raw.on('close', close);
  });

  // ---- Flower(TM) stations ----
  app.get('/v1/stations', async (req) => { who(req, ...READERS); return fleet.listStations(db); });
  app.post('/v1/stations', async (req, reply) => {
    const p = who(req, 'commander');
    reply.status(201);
    return fleet.createStation(db, actorOf(p), StationBody.parse(req.body));
  });
  app.get('/v1/stations/:id', async (req) => {
    const p = who(req, ...ROLES);
    const { id } = IdParam.parse(req.params);
    requireStationScope(p, id);
    return fleet.getStation(db, id);
  });
  app.post('/v1/stations/:id/heartbeat', async (req) => {
    const p = who(req, 'station');
    const { id } = IdParam.parse(req.params);
    requireStationScope(p, id);
    const b = z.object({ status: z.enum(['online', 'degraded']).default('online'), firmware: z.string().max(64).optional() }).parse(req.body ?? {});
    return fleet.stationHeartbeat(db, actorOf(p), id, b.status, b.firmware);
  });
  app.get('/v1/stations/:id/readiness', async (req) => {
    const p = who(req, ...ROLES);
    const { id } = IdParam.parse(req.params);
    requireStationScope(p, id);
    return fleet.readiness(db, id);
  });
  /** Work queue the Flower(TM) polls: aircraft to launch (with assigned cells) and aircraft to recover. */
  app.get('/v1/stations/:id/orders', async (req) => {
    const p = who(req, 'station', 'commander', 'operator');
    const { id } = IdParam.parse(req.params);
    requireStationScope(p, id);
    fleet.getStationRow(db, id);
    const out = missions.listOpenMissionsForStation(db, id).map((m) => {
      const cells = missions.listCells(db, m.id).filter((c) => c.status === 'assigned');
      const aircraft = fleet.listAircraft(db, { missionId: m.id }).map((a) => ({
        id: a.id, serial: a.serial, state: a.state,
        cells: cells.filter((c) => c.aircraftId === a.id).map((c) => ({ cellId: c.cellId, h3: c.h3, center: c.center })),
      }));
      return { missionId: m.id, status: m.status, limits: m.limits, noGo: m.noGo,
        launch: aircraft.filter((a) => a.state === 'launching'),
        recover: aircraft.filter((a) => a.state === 'returning'),
        tasks: aircraft.filter((a) => a.state === 'airborne') };
    });
    return { stationId: id, missions: out };
  });

  // ---- POLLEN(TM) aircraft ----
  app.get('/v1/aircraft', async (req) => {
    who(req, ...READERS);
    const q = z.object({ stationId: uuid.optional(), missionId: uuid.optional(), state: z.string().optional() }).parse(req.query);
    return fleet.listAircraft(db, q);
  });
  app.post('/v1/aircraft', async (req, reply) => {
    const p = who(req, 'commander', 'operator');
    const b = z.object({ serial: z.string().min(1).max(64), stationId: uuid, bay: z.number().int().min(0),
      firmware: z.string().max(64).optional() }).parse(req.body);
    reply.status(201);
    return fleet.registerAircraft(db, actorOf(p), b);
  });
  app.get('/v1/aircraft/:id', async (req) => {
    const p = who(req, ...ROLES);
    const a = fleet.getAircraft(db, IdParam.parse(req.params).id);
    requireStationScope(p, a.stationId);
    return a;
  });
  app.get('/v1/aircraft/:id/track', async (req) => {
    who(req, ...READERS);
    const q = z.object({ missionId: uuid.optional(), limit: z.coerce.number().int().min(1).max(10_000).default(1000) }).parse(req.query);
    return fleet.track(db, IdParam.parse(req.params).id, q.missionId, q.limit);
  });
  app.post('/v1/aircraft/:id/status', async (req) => {
    const p = who(req, 'station');
    const { id } = IdParam.parse(req.params);
    requireStationScope(p, fleet.getAircraftRow(db, id).station_id);
    const b = z.object({ batteryPct: pct, healthPct: pct.optional(), state: z.enum(['charging', 'ready', 'docked']).optional() }).parse(req.body);
    return fleet.reportDockedStatus(db, actorOf(p), id, b);
  });
  app.post('/v1/aircraft/:id/maintenance', async (req) => {
    const p = who(req, 'commander', 'operator', 'station');
    const { id } = IdParam.parse(req.params);
    const b = z.object({ action: z.enum(['enter', 'exit']), reason: z.string().max(500).optional() }).parse(req.body);
    if (p.role === 'station') requireStationScope(p, fleet.getAircraftRow(db, id).station_id);
    return fleet.setMaintenance(db, p, actorOf(p), id, b.action, b.reason);
  });
  // The OpenClaw agent may only take actions that bring aircraft home or acknowledge alerts.
  app.post('/v1/aircraft/:id/return', async (req) => {
    const p = who(req, 'commander', 'operator', 'agent');
    return missions.returnAircraft(db, p, IdParam.parse(req.params).id, Reason.parse(req.body).reason);
  });
  app.post('/v1/aircraft/:id/lost', async (req, reply) => {
    const p = who(req, 'commander', 'operator', 'station');
    missions.markLost(db, p, IdParam.parse(req.params).id, Reason.parse(req.body).reason);
    return reply.status(204).send();
  });
  app.post('/v1/aircraft/:id/dock', async (req) => {
    const p = who(req, 'station');
    const b = z.object({ stationId: uuid, bay: z.number().int().min(0), batteryPct: pct }).parse(req.body);
    return missions.dock(db, p, IdParam.parse(req.params).id, b);
  });
  app.post('/v1/aircraft/:id/firmware', async (req) => {
    const p = who(req, 'station');
    const { id } = IdParam.parse(req.params);
    requireStationScope(p, fleet.getAircraftRow(db, id).station_id);
    const b = z.object({ version: z.string().min(1).max(64), sha256: sha }).parse(req.body);
    return fleet.reportFirmwareInstall(db, actorOf(p), id, b.version, b.sha256);
  });

  // ---- Telemetry ----
  /** JSON ({ points: [...] }) or protobuf (infinitum.pollen.v1.TelemetryBatch, application/x-protobuf). */
  app.post('/v1/telemetry', async (req) => {
    const p = who(req, 'station');
    if (Buffer.isBuffer(req.body)) {
      const batch = decodeTelemetryBatch(req.body);
      if (batch.stationId && batch.stationId !== p.stationId) throw new HttpError(403, 'forbidden', 'batch station_id does not match this station');
      return { ...missions.ingestTelemetry(db, p, Telemetry.parse({ points: batch.points }).points), sequence: batch.sequence };
    }
    return missions.ingestTelemetry(db, p, Telemetry.parse(req.body).points);
  });

  // ---- Missions ----
  app.get('/v1/missions', async (req) => {
    who(req, ...READERS);
    return missions.listMissions(db, z.object({ status: z.string().optional() }).parse(req.query).status);
  });
  app.post('/v1/missions', async (req, reply) => {
    const p = who(req, 'commander', 'operator');
    reply.status(201);
    return missions.createMission(db, p, MissionBody.parse(req.body));
  });
  // ARGUS survey tasking. Creates a draft only. Kind is survey; unknown fields are rejected.
  const SurveyTaskBody = MissionBody.extend({
    source: z.literal('argus'),
    externalId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, 'external id'),
    kind: z.literal('survey'),
    note: z.string().max(280).optional(),
  }).strict();
  app.post('/v1/tasking', async (req, reply) => {
    const p = who(req, 'commander', 'operator');
    const result = tasking.acceptSurveyTask(db, p, SurveyTaskBody.parse(req.body));
    reply.status(result.created ? 201 : 200);
    return result.task;
  });
  app.get('/v1/tasking', async (req) => {
    const p = who(req, ...ROLES);
    const q = z.object({ externalId: z.string().max(128).optional() }).parse(req.query);
    return tasking.listSurveyTasks(db, p, q.externalId);
  });
  app.get('/v1/tasking/:id', async (req) => {
    const p = who(req, ...ROLES);
    return tasking.getSurveyTask(db, p, IdParam.parse(req.params).id);
  });
  app.post('/v1/tasking/:id/notify', async (req) => {
    const p = who(req, 'commander', 'operator');
    return tasking.notifySurveyTask(db, p, IdParam.parse(req.params).id, taskStatus);
  });
  // Ownship positions for ODIN. Preview does not call out; publish does, when a feed URL is set.
  app.get('/v1/reports/odin', async (req) => {
    const p = who(req, ...ROLES);
    const built = reports.fleetPositionReports(db, p);
    return { reports: built };
  });
  app.post('/v1/reports/odin', async (req) => {
    const p = who(req, 'commander', 'operator');
    return reports.publishFleetReport(db, p, odin);
  });
  app.get('/v1/missions/:id', async (req) => { who(req, ...READERS); return missions.getMission(db, IdParam.parse(req.params).id); });
  app.get('/v1/missions/:id/cells', async (req) => { who(req, ...READERS); return missions.listCells(db, IdParam.parse(req.params).id); });
  app.post('/v1/missions/:id/submit', async (req) =>
    missions.submitMission(db, who(req, 'commander', 'operator'), IdParam.parse(req.params).id));
  app.post('/v1/missions/:id/approve', async (req) =>
    missions.approveMission(db, who(req, 'commander'), IdParam.parse(req.params).id));
  app.post('/v1/missions/:id/reject', async (req) =>
    missions.rejectMission(db, who(req, 'commander'), IdParam.parse(req.params).id, Reason.parse(req.body).reason));
  app.post('/v1/missions/:id/launch', async (req) =>
    missions.launchMission(db, who(req, 'commander', 'operator'), IdParam.parse(req.params).id));
  app.post('/v1/missions/:id/recall', async (req) => {
    const p = who(req, 'commander', 'operator', 'agent');
    const { reason } = z.object({ reason: Reason.shape.reason.default('operator recall') }).parse(req.body ?? {});
    return missions.recallMission(db, actorOf(p), IdParam.parse(req.params).id, reason);
  });
  app.post('/v1/missions/:id/abort', async (req) => {
    const p = who(req, 'commander', 'operator', 'agent');
    const { id } = IdParam.parse(req.params);
    // The agent can stop a mission in flight, but not cancel planning work that people own.
    if (p.role === 'agent' && !['active', 'recalling'].includes(missions.getMission(db, id).status)) {
      throw new HttpError(403, 'forbidden', 'agent keys can only abort missions that are in flight');
    }
    return missions.abortMission(db, p, id, Reason.parse(req.body).reason);
  });
  app.post('/v1/missions/:id/cells/:cellId/covered', async (req) => {
    const p = who(req, 'station');
    const { id, cellId } = params({ id: uuid, cellId: z.coerce.number().int().min(0) }).parse(req.params);
    const b = z.object({ aircraftId: uuid }).parse(req.body);
    return missions.markCellCovered(db, p, id, cellId, b.aircraftId);
  });

  // ---- Alerts ----
  app.get('/v1/alerts', async (req) => {
    who(req, ...READERS);
    return fleet.listAlerts(db, z.object({ open: z.enum(['true', 'false']).default('true') }).parse(req.query).open === 'true');
  });
  app.post('/v1/alerts/:id/ack', async (req, reply) => {
    const p = who(req, 'commander', 'operator', 'agent');
    fleet.acknowledgeAlert(db, actorOf(p), params({ id: z.coerce.number().int() }).parse(req.params).id);
    return reply.status(204).send();
  });

  // ---- Firmware attestation & captures ----
  app.get('/v1/firmware', async (req) => { who(req, ...ROLES); return fleet.listFirmware(db); });
  app.post('/v1/firmware', async (req, reply) => {
    const p = who(req, 'commander');
    const b = z.object({ target: z.enum(['station', 'aircraft']), version: z.string().min(1).max(64), sha256: sha }).parse(req.body);
    reply.status(201);
    return fleet.attestFirmware(db, actorOf(p), b);
  });
  app.post('/v1/captures', async (req, reply) => {
    const p = who(req, 'station');
    const b = z.object({ aircraftId: uuid, stationId: uuid, missionId: uuid.optional(), uri: z.string().url().max(2048),
      sha256: sha, bytes: z.number().int().min(0) }).parse(req.body);
    requireStationScope(p, b.stationId);
    requireStationScope(p, fleet.getAircraftRow(db, b.aircraftId).station_id);
    reply.status(201);
    return fleet.recordCapture(db, actorOf(p), b);
  });
  app.get('/v1/captures', async (req) => {
    who(req, ...READERS);
    return fleet.listCaptures(db, z.object({ missionId: uuid.optional() }).parse(req.query).missionId);
  });

  // ---- Signed station commands ----
  app.get('/v1/signing-key', async (req) => {
    who(req, ...ROLES);
    const s = signerFor(db);
    return { keyId: s.keyId, alg: 'Ed25519', publicKeyPem: s.publicKeyPem };
  });
  /** A Flower(TM) fetches commands after the last counter it executed, verifies each, then acks it. */
  app.get('/v1/stations/:id/commands', async (req) => {
    const p = who(req, 'station', 'commander', 'operator', 'auditor');
    const { id } = IdParam.parse(req.params);
    requireStationScope(p, id);
    fleet.getStationRow(db, id);
    const q = z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(1000).default(200) }).parse(req.query);
    persistCommands(db); // a counter a station has seen must survive a crash
    return listCommands(db, id, q.after, q.limit);
  });
  app.post('/v1/stations/:id/commands/:commandId/ack', async (req, reply) => {
    const p = who(req, 'station');
    const { id, commandId } = params({ id: uuid, commandId: uuid }).parse(req.params);
    requireStationScope(p, id);
    const b = z.object({ status: z.enum(['executed', 'rejected']), detail: z.string().max(500).optional() }).parse(req.body);
    tx(db, () => ackCommand(db, actorOf(p), id, commandId, b.status, b.detail));
    return reply.status(204).send();
  });

  // ---- Device certificates (mTLS) ----
  app.get('/v1/device-certs', async (req) => { who(req, 'commander', 'auditor'); return listDeviceCerts(db); });
  app.post('/v1/device-certs', async (req, reply) => {
    const p = who(req, 'commander');
    const b = z.object({ pem: z.string().min(1).max(20_000) }).parse(req.body);
    reply.status(201);
    return tx(db, () => registerDeviceCert(db, actorOf(p), ca, b.pem));
  });
  app.post('/v1/device-certs/:fingerprint/revoke', async (req, reply) => {
    const p = who(req, 'commander');
    const { fingerprint } = params({ fingerprint: z.string().regex(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/) }).parse(req.params);
    tx(db, () => revokeDeviceCert(db, actorOf(p), fingerprint));
    return reply.status(204).send();
  });

  // ---- PX4 vehicles ----
  // Binding a link does not arm or launch. Flight MAVLink is sent only for signed station
  // commands, and only when the bridge is enabled. Agent keys cannot create links.
  app.get('/v1/px4', async (req) => {
    who(req, ...READERS);
    return px4Status(db, px4);
  });
  app.post('/v1/px4/links', async (req, reply) => {
    const p = who(req, 'commander', 'operator');
    const b = z.object({
      aircraftId: uuid,
      endpoint: z.string().min(1).max(128),
      systemId: z.number().int().min(1).max(254).optional(),
    }).parse(req.body);
    reply.status(201);
    return createPx4Link(db, actorOf(p), b, px4.allowRemote);
  });
  app.delete('/v1/px4/links/:id', async (req, reply) => {
    const p = who(req, 'commander', 'operator');
    removePx4Link(db, actorOf(p), IdParam.parse(req.params).id);
    return reply.status(204).send();
  });

  // ---- LiDAR / sonar maps ----
  // Navigation only. These routes do not approve a mission, arm an aircraft, or task an engagement.
  const poseBody = z.object({
    x: z.number().min(-100_000).max(100_000),
    y: z.number().min(-100_000).max(100_000),
    z: z.number().min(-5_000).max(20_000),
    yaw: z.number().min(-Math.PI * 2).max(Math.PI * 2),
    pitch: z.number().min(-Math.PI).max(Math.PI).default(0),
    roll: z.number().min(-Math.PI).max(Math.PI).default(0),
  });
  const MapBody = z.object({
    name: z.string().min(1).max(120),
    missionId: uuid.optional(),
    stationId: uuid.optional(),
    originLat: z.number().min(-90).max(90),
    originLon: z.number().min(-180).max(180),
    originAltM: z.number().min(-500).max(10_000).default(0),
    resolutionM: z.number().min(0.05).max(5).default(0.5),
  });
  app.get('/v1/maps', async (req) => {
    const p = who(req, ...READERS);
    return maps.listMaps(db, p.role === 'station' ? p.stationId : null);
  });
  app.post('/v1/maps', async (req, reply) => {
    const p = who(req, 'commander', 'operator', 'station');
    reply.status(201);
    return maps.createMap(db, p, MapBody.parse(req.body));
  });
  app.get('/v1/maps/:id', async (req) => {
    const p = who(req, ...READERS);
    const { id } = IdParam.parse(req.params);
    const view = maps.getMap(db, id);
    if (p.role === 'station' && view.stationId !== p.stationId) throw new HttpError(403, 'forbidden', 'station key not authorized for this station');
    return view;
  });
  const stationMap = (p: Principal, id: string) => {
    const view = maps.getMap(db, id);
    if (p.role === 'station' && view.stationId !== p.stationId) {
      throw new HttpError(403, 'forbidden', 'station key not authorized for this station');
    }
    return view;
  };
  app.get('/v1/maps/:id/voxels', async (req) => {
    const p = who(req, ...READERS);
    const { id } = IdParam.parse(req.params);
    stationMap(p, id);
    const q = z.object({ limit: z.coerce.number().int().min(1).max(5_000).default(500) }).parse(req.query);
    return maps.listVoxels(db, id, q.limit);
  });
  app.get('/v1/maps/:id/query', async (req) => {
    const p = who(req, ...READERS);
    const { id } = IdParam.parse(req.params);
    stationMap(p, id);
    const q = z.object({
      x: coord, y: coord, z: coord,
    }).parse(req.query);
    return maps.queryMap(db, id, q);
  });
  app.get('/v1/maps/:id/export', async (req, reply) => {
    const p = who(req, ...READERS);
    const { id } = IdParam.parse(req.params);
    stationMap(p, id);
    const q = z.object({ format: z.enum(['pcd', 'ply']).default('pcd') }).parse(req.query);
    const file = maps.exportMap(db, id, q.format);
    return reply.type('text/plain; charset=utf-8').header('content-disposition', `attachment; filename="${file.filename}"`).send(file.body);
  });
  app.get('/v1/maps/:id/feeds', async (req) => {
    const p = who(req, ...READERS);
    const { id } = IdParam.parse(req.params);
    stationMap(p, id);
    return maps.mapFeeds(db, id);
  });
  app.get('/v1/maps/:id/avoidance/:aircraftId', async (req) => {
    const p = who(req, ...READERS);
    const { id, aircraftId } = params({ id: uuid, aircraftId: uuid }).parse(req.params);
    stationMap(p, id);
    const advisory = maps.latestAdvisory(db, id, aircraftId);
    if (!advisory) throw new HttpError(404, 'not_found', 'advisory not found');
    return advisory;
  });
  app.post('/v1/maps/:id/lidar', async (req) => {
    const p = who(req, 'commander', 'operator', 'station');
    const point = z.object({ x: finite, y: finite, z: finite, intensity: finite.optional() });
    const ret = z.object({
      azimuthRad: finite, elevationRad: finite,
      rangeM: finite.optional(), rangeMm: finite.optional(), intensity: finite.optional(),
    });
    const b = z.object({
      aircraftId: uuid,
      sensorId: z.string().min(1).max(64),
      vendor: z.enum(['livox', 'ouster', 'velodyne', 'cartesian']),
      pose: poseBody,
      register: z.boolean().default(false),
      ts: z.string().datetime().optional(),
      points: z.array(point).max(4_000).optional(),
      returns: z.array(ret).max(4_000).optional(),
    }).parse(req.body);
    return maps.ingestLidar(db, p, IdParam.parse(req.params).id, {
      aircraftId: b.aircraftId,
      pose: b.pose,
      register: b.register,
      ts: b.ts,
      frame: { vendor: b.vendor, sensorId: b.sensorId, points: b.points, returns: b.returns },
    });
  });
  app.post('/v1/maps/:id/sonar', async (req) => {
    const p = who(req, 'commander', 'operator', 'station');
    const b = z.object({
      aircraftId: uuid,
      arrayId: z.string().min(1).max(64),
      pose: poseBody,
      beams: z.array(z.object({
        id: z.string().min(1).max(64),
        azimuthRad: finite,
        elevationRad: finite,
        minRangeM: z.number().min(0).max(100).default(0.15),
        maxRangeM: z.number().min(0.2).max(40).default(8),
      })).min(1).max(64),
      returns: z.array(z.object({ beamId: z.string().min(1).max(64), rangeM: finite.nullable() })).min(1).max(64),
    }).parse(req.body);
    return maps.ingestSonar(db, p, IdParam.parse(req.params).id, b);
  });
  app.get('/v1/maps/:id/landing-site', async (req) => {
    const p = who(req, ...READERS);
    const { id } = IdParam.parse(req.params);
    stationMap(p, id);
    const q = z.object({
      x: coord.optional(), y: coord.optional(), z: coord.optional(),
    }).parse(req.query);
    const near = q.x === undefined ? null : { x: q.x, y: q.y ?? 0, z: q.z ?? 0 };
    return maps.landingSite(db, id, near);
  });
  app.get('/v1/maps/:id/ccsds', async (req) => {
    const p = who(req, ...READERS);
    const { id } = IdParam.parse(req.params);
    stationMap(p, id);
    return maps.mapPacket(db, id);
  });
  app.get('/v1/maps/:id/mcap', async (req, reply) => {
    const p = who(req, ...READERS);
    const { id } = IdParam.parse(req.params);
    stationMap(p, id);
    const body = maps.mapMcap(db, id);
    return reply.type('application/octet-stream').header('content-disposition', 'attachment; filename="map.mcap"').send(body);
  });
  app.post('/v1/maps/:id/fuse', async (req) => {
    const p = who(req, 'commander', 'operator');
    const b = z.object({ sourceMapId: uuid }).parse(req.body);
    return maps.fuseMaps(db, p, IdParam.parse(req.params).id, b.sourceMapId);
  });
  // Posts the feed bundle. The body sent to ODIN is reports only; the map layer is a separate document.
  app.post('/v1/maps/:id/publish', async (req) => {
    const p = who(req, 'commander', 'operator');
    return maps.publishMap(db, p, IdParam.parse(req.params).id, odin);
  });

  // ---- Ledger ----
  app.get('/v1/ledger', async (req) => {
    who(req, 'commander', 'auditor');
    const q = z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(1000).default(100) }).parse(req.query);
    return ledger.list(db, q.after, q.limit);
  });
  app.get('/v1/ledger/verify', async (req) => { who(req, 'commander', 'auditor'); return ledger.verify(db); });

  // ---- Ontology (Unity Catalog style semantic layer over the fleet domain) ----
  // Keep the read model fresh: any successful product write marks it dirty and the next ontology
  // request re-projects first (lazy, coalesced, no background work that could outlive the DB).
  let ontologyDirty = false;
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    if (reply.statusCode >= 400 || req.url.startsWith('/v1/ontology')) return;
    ontologyDirty = true;
  });
  app.addHook('preHandler', async (req) => {
    if (!ontologyDirty || !req.url.startsWith('/v1/ontology') || req.url.startsWith('/v1/ontology/project')) return;
    ontologyDirty = false;
    try { projectProductData(db, ontology); } catch (err) { ontologyDirty = true; req.log.error({ err }, 'ontology re-projection failed'); }
  });
  const OntologyFilter = z.object({
    property: z.string().min(1),
    op: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'exists']),
    value: z.unknown().optional(),
  });
  const ObjectRef = (s: string) => {
    const i = s.indexOf(':');
    if (i <= 0 || i === s.length - 1) throw badRequest('object reference must look like Type:id');
    return { objectType: s.slice(0, i), id: s.slice(i + 1) };
  };
  app.get('/v1/ontology', async (req) => {
    who(req, ...READERS);
    return {
      objectTypes: ontology.listObjectTypes().map((t) => t.name),
      linkTypes: ontology.listLinkTypes().map((l) => l.name),
      metrics: ontology.listMetrics().map((m) => m.name),
      actions: ontology.listActionTypes().map((a) => a.name),
    };
  });
  app.get('/v1/ontology/types', async (req) => {
    who(req, ...READERS);
    return { objectTypes: ontology.listObjectTypes(), linkTypes: ontology.listLinkTypes() };
  });
  app.get('/v1/ontology/types/:name', async (req) => {
    who(req, ...READERS);
    const { name } = params({ name: z.string().min(1) }).parse(req.params);
    const t = ontology.getObjectType(name);
    if (!t) throw notFound(`object type ${name}`);
    return t;
  });
  app.get('/v1/ontology/links', async (req) => { who(req, ...READERS); return ontology.listLinkTypes(); });
  app.get('/v1/ontology/links/:name/instances', async (req) => {
    who(req, ...READERS);
    const { name } = params({ name: z.string().min(1) }).parse(req.params);
    return ontology.listLinkInstances(name);
  });
  app.get('/v1/ontology/metrics', async (req) => { who(req, ...READERS); return ontology.listMetrics(); });
  app.post('/v1/ontology/metrics/:name/query', async (req) => {
    who(req, ...READERS);
    const { name } = params({ name: z.string().min(1) }).parse(req.params);
    const b = z.object({
      groupBy: z.array(z.string().min(1)).max(3).optional(),
      where: z.array(OntologyFilter).max(50).optional(),
      limit: z.number().int().min(1).max(1000).optional(),
    }).parse(req.body ?? {});
    return ontology.computeMetric(name, b as any);
  });
  app.post('/v1/ontology/objects/:type/search', async (req) => {
    who(req, ...READERS);
    const { type } = params({ type: z.string().min(1) }).parse(req.params);
    const b = z.object({
      where: z.array(OntologyFilter).max(50).optional(),
      orderBy: z.object({ property: z.string().min(1), direction: z.enum(['asc', 'desc']).optional() }).optional(),
      limit: z.number().int().min(1).max(1000).optional(),
      offset: z.number().int().min(0).optional(),
    }).parse(req.body ?? {});
    return ontology.searchObjects(type, b as any);
  });
  app.get('/v1/ontology/objects/:type/:id', async (req) => {
    who(req, ...READERS);
    const { type, id } = params({ type: z.string().min(1), id: z.string().min(1) }).parse(req.params);
    const obj = ontology.getObject(type, id);
    if (!obj) throw notFound(`${type} ${id}`);
    return obj;
  });
  app.get('/v1/ontology/objects/:type/:id/neighbors', async (req) => {
    who(req, ...READERS);
    const { type, id } = params({ type: z.string().min(1), id: z.string().min(1) }).parse(req.params);
    const q = z.object({ link: z.string().min(1).optional(), direction: z.enum(['out', 'in', 'both']).optional() }).parse(req.query);
    if (!ontology.getObject(type, id)) throw notFound(`${type} ${id}`);
    return ontology.getNeighbors(type, id, q);
  });
  app.get('/v1/ontology/objects/:type/:id/traverse', async (req) => {
    who(req, ...READERS);
    const { type, id } = params({ type: z.string().min(1), id: z.string().min(1) }).parse(req.params);
    const q = z.object({
      maxDepth: z.coerce.number().int().min(1).max(10).optional(),
      maxNodes: z.coerce.number().int().min(1).max(10000).optional(),
      direction: z.enum(['out', 'in', 'both']).optional(),
      links: z.string().optional(),
    }).parse(req.query);
    if (!ontology.getObject(type, id)) throw notFound(`${type} ${id}`);
    return ontology.traverse(type, id, {
      maxDepth: q.maxDepth, maxNodes: q.maxNodes, direction: q.direction,
      links: q.links ? q.links.split(',').filter(Boolean) : undefined,
    });
  });
  app.get('/v1/ontology/path', async (req) => {
    who(req, ...READERS);
    const q = z.object({
      from: z.string().min(3), to: z.string().min(3),
      maxDepth: z.coerce.number().int().min(1).max(10).optional(),
      direction: z.enum(['out', 'in', 'both']).optional(),
    }).parse(req.query);
    const found = ontology.findPath(ObjectRef(q.from), ObjectRef(q.to), { maxDepth: q.maxDepth, direction: q.direction });
    return { from: q.from, to: q.to, path: found ?? null };
  });
  app.get('/v1/ontology/lineage', async (req) => {
    who(req, ...READERS);
    const q = z.object({ node: z.string().min(1).optional(), includeDerived: z.enum(['true', 'false']).optional() }).parse(req.query);
    return ontology.listLineage({ node: q.node, includeDerived: q.includeDerived === 'false' ? false : undefined });
  });
  const LineageQuery = z.object({
    node: z.string().min(1),
    column: z.string().min(1).optional(),
    maxDepth: z.coerce.number().int().min(1).max(50).optional(),
    includeDerived: z.enum(['true', 'false']).optional(),
  });
  app.get('/v1/ontology/lineage/impact', async (req) => {
    who(req, ...READERS);
    const q = LineageQuery.parse(req.query);
    return ontology.analyzeImpact(q.node, { column: q.column, maxDepth: q.maxDepth, includeDerived: q.includeDerived !== 'false' });
  });
  app.get('/v1/ontology/lineage/upstream', async (req) => {
    who(req, ...READERS);
    const q = LineageQuery.parse(req.query);
    return ontology.traceUpstream(q.node, { column: q.column, maxDepth: q.maxDepth, includeDerived: q.includeDerived !== 'false' });
  });
  app.get('/v1/ontology/actions', async (req) => { who(req, ...READERS); return ontology.listActionTypes(); });
  app.post('/v1/ontology/actions/:name/execute', async (req) => {
    const p = who(req, 'commander', 'operator', 'agent', 'auditor');
    const { name } = params({ name: z.string().min(1) }).parse(req.params);
    const b = z.object({
      targetId: z.union([z.string(), z.number()]).optional(),
      params: z.record(z.unknown()).optional(),
      dryRun: z.boolean().optional(),
    }).parse(req.body ?? {});
    if (p.role === 'auditor' && b.dryRun !== true) throw forbidden('auditors may only dry-run ontology actions');
    return ontology.executeAction(name, {
      actor: {
        id: actorOf(p), roles: [p.role],
        attributes: { role: p.role, name: p.name, ...(p.stationId ? { stationId: p.stationId } : {}) },
      },
      targetId: b.targetId === undefined ? undefined : String(b.targetId),
      params: b.params,
      dryRun: b.dryRun,
    });
  });
  app.get('/v1/ontology/audit', async (req) => {
    who(req, 'commander', 'auditor', 'agent');
    const q = z.object({
      afterSeq: z.coerce.number().int().min(0).optional(),
      limit: z.coerce.number().int().min(1).max(1000).optional(),
      action: z.string().min(1).optional(),
    }).parse(req.query);
    return ontology.listActionAudit(q);
  });
  app.get('/v1/ontology/audit/verify', async (req) => { who(req, 'commander', 'auditor'); return ontology.verifyActionAudit(); });
  // Re-project the product tables (stations, aircraft, missions, cells, alerts, tasks, captures, maps).
  app.post('/v1/ontology/project', async (req) => { who(req, 'commander', 'operator'); ontologyDirty = false; return projectProductData(db, ontology); });
  // MCP-style tool descriptors for AI agents (OpenClaw and other MCP clients).
  app.get('/v1/ontology/tools', async (req) => {
    who(req, ...READERS);
    const tools = ontologyToolDescriptors();
    // ?format=mcp returns the strict MCP tools/list shape (name, description, inputSchema only).
    if ((req.query as { format?: string } | undefined)?.format === 'mcp') {
      return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    }
    return { tools };
  });
  // Single tool-call entry point for agents: resolves a descriptor by name, fills the path template
  // from the arguments and re-dispatches internally with the caller's own key, so RBAC/ABAC, validation
  // and audit behave exactly as on the direct route.
  app.post('/v1/ontology/tools/call', async (req, reply) => {
    who(req, ...READERS);
    const b = z.object({ name: z.string().min(1), arguments: z.record(z.unknown()).optional() }).parse(req.body ?? {});
    const tool = ontologyToolDescriptors().find((t) => t.name === b.name);
    if (!tool) throw notFound(`tool ${b.name}`);
    const args: Record<string, unknown> = { ...(b.arguments ?? {}) };
    const tplPath = tool.name === 'ontology_describe' && args.name === undefined ? '/v1/ontology/types' : tool.path;
    const path = tplPath.replace(/\{(\w+)\}/g, (_m, k: string) => {
      const v = args[k];
      delete args[k];
      if (typeof v !== 'string' && typeof v !== 'number') throw badRequest(`missing path argument: ${k}`);
      return encodeURIComponent(String(v));
    });
    let url = path;
    let payload: string | undefined;
    if (tool.method === 'GET') {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(args)) {
        if (v === undefined || v === null) continue;
        if (typeof v === 'object') throw badRequest(`argument ${k} must be a scalar for this tool`);
        qs.set(k, String(v));
      }
      if ([...qs].length) url += `?${qs}`;
    } else {
      payload = JSON.stringify(args);
    }
    const key = req.headers['x-api-key'];
    const res = await app.inject({
      method: tool.method, url,
      headers: { ...(typeof key === 'string' ? { 'x-api-key': key } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) },
      ...(payload ? { payload } : {}),
    });
    reply.status(res.statusCode);
    return { tool: tool.name, status: res.statusCode, result: res.json() };
  });

  return app;
}
