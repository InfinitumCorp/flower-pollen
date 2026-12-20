/**
 * Swarm link between signed Flower(TM) commands and PX4 vehicles.
 *
 * Off unless the process is started with FP_PX4_ENABLED=1. Each poll reads station
 * commands that have not been dispatched, verifies them with the same Ed25519 rules
 * a station uses, and sends MAVLink only for the plan in ./plan.ts. The Flower's own
 * command ack is left untouched: this bridge records px4.command_sent / px4.command_rejected.
 *
 * Telemetry goes back through ingestTelemetry, so no-go breaches and low battery still
 * call the aircraft home and issue a return command. That return is what produces RTL.
 */
import dgram from 'node:dgram';
import { type DB, all, one, run, now, tx } from '../db.ts';
import { record } from '../ledger.ts';
import { alertCommandRejected, type CommandBody, type SignedCommand, verifyCommand, signerFor } from '../commands.ts';
import type { Principal } from '../auth.ts';
import { ingestTelemetry } from '../domain/missions.ts';
import { listPx4Links, type Px4Link } from './links.ts';
import { planPx4Actions, type PlanInput, type Px4Action } from './plan.ts';
import {
  AUTOPILOT_COMPONENT_ID, CMD, CRC_EXTRA, GCS_COMPONENT_ID, GCS_SYSTEM_ID, MSG,
  MAV_MISSION_ACCEPTED, MAV_MODE_FLAG_CUSTOM_MODE_ENABLED, MAV_RESULT_ACCEPTED, MAV_RESULT_IN_PROGRESS,
  PX4_MAIN_MODE_AUTO, PX4_SUB_MODE_AUTO_MISSION,
  commandLongPayload, decodeDatagram, encodeFrame, gcsHeartbeatPayload,
  missionCountPayload, missionItemIntPayload,
  readBatteryRemaining, readCommandAck, readGlobalPosition, readMissionAck, readMissionRequest,
} from './mavlink.ts';

/** Ledger actor for positions the bridge feeds into the existing telemetry checks. Not an API key. */
const PX4_PRINCIPAL: Principal = { id: 'px4-bridge', name: 'px4-bridge', role: 'operator', stationId: null };

const ONLINE_MS = 3_000;
const CLIMB_ALT_M = 1;
const LOOKBACK_MS = 60 * 60 * 1000;

export interface VehicleSnapshot {
  linkId: string;
  aircraftId: string;
  endpoint: string;
  systemId: number | null;
  observedSystemId: number | null;
  peer: string | null;
  lastHeartbeatAt: string | null;
  batteryPct: number | null;
  position: { lat: number; lon: number; altM: number } | null;
}

export interface Px4Bridge {
  snapshot(): VehicleSnapshot[];
  close(): Promise<void>;
}

export interface BridgeOptions {
  allowRemote: boolean;
  pollMs?: number;
  ackTimeoutMs?: number;
  telemetryMinIntervalMs?: number;
  log?: (obj: Record<string, unknown>, msg: string) => void;
}

interface AckWaiter { command: number; resolve: (result: number) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
interface SeqWaiter { seq: number; resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
interface TypeWaiter { resolve: (type: number) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }

interface Vehicle {
  linkId: string;
  aircraftId: string;
  endpoint: string;
  systemId: number | null;
  observedSystemId: number | null;
  peer: { address: string; port: number } | null;
  seq: number;
  lastSeenMs: number | null;
  batteryPct: number | null;
  position: { lat: number; lon: number; altM: number } | null;
  lastIngestMs: number;
  tail: Promise<void>;
  ackWaiters: AckWaiter[];
  ackInbox: { command: number; result: number }[];
  requestWaiters: SeqWaiter[];
  requestInbox: number[];
  missionAckWaiters: TypeWaiter[];
  missionAckInbox: number[];
}

interface EndpointSock {
  socket: dgram.Socket;
  vehicles: Map<string, Vehicle>;
}

export async function startPx4Bridge(db: DB, opts: BridgeOptions): Promise<Px4Bridge> {
  const pollMs = opts.pollMs ?? 500;
  const ackTimeoutMs = opts.ackTimeoutMs ?? 1_500;
  const telemetryMinIntervalMs = opts.telemetryMinIntervalMs ?? 1_000;
  const log = opts.log ?? (() => {});
  const sockets = new Map<string, EndpointSock>();
  const inFlight = new Set<string>();
  let stopped = false;

  const failVehicle = (vehicle: Vehicle, reason: string) => {
    const err = new Error(reason);
    for (const w of vehicle.ackWaiters.splice(0)) { clearTimeout(w.timer); w.reject(err); }
    for (const w of vehicle.requestWaiters.splice(0)) { clearTimeout(w.timer); w.reject(err); }
    for (const w of vehicle.missionAckWaiters.splice(0)) { clearTimeout(w.timer); w.reject(err); }
  };

  const send = (sock: dgram.Socket, vehicle: Vehicle, messageId: number, payload: Buffer) => {
    if (stopped) throw new Error('bridge closed');
    if (!vehicle.peer) throw new Error('no peer');
    const extra = CRC_EXTRA[messageId];
    if (extra === undefined) throw new Error(`no crc for message ${messageId}`);
    const frame = encodeFrame({
      seq: vehicle.seq, systemId: GCS_SYSTEM_ID, componentId: GCS_COMPONENT_ID, messageId, payload, crcExtra: extra,
    });
    vehicle.seq = (vehicle.seq + 1) & 0xff;
    sock.send(frame, vehicle.peer.port, vehicle.peer.address);
  };

  const waitAck = (vehicle: Vehicle, command: number) => new Promise<number>((resolve, reject) => {
    const pending = vehicle.ackInbox.findIndex((a) => a.command === command);
    if (pending >= 0) { resolve(vehicle.ackInbox.splice(pending, 1)[0].result); return; }
    const timer = setTimeout(() => {
      vehicle.ackWaiters = vehicle.ackWaiters.filter((w) => w !== waiter);
      reject(new Error(`no acknowledgement for command ${command}`));
    }, ackTimeoutMs);
    const waiter: AckWaiter = { command, resolve, reject, timer };
    vehicle.ackWaiters.push(waiter);
  });

  const waitRequest = (vehicle: Vehicle, seq: number) => new Promise<void>((resolve, reject) => {
    const pending = vehicle.requestInbox.indexOf(seq);
    if (pending >= 0) { vehicle.requestInbox.splice(pending, 1); resolve(); return; }
    const timer = setTimeout(() => {
      vehicle.requestWaiters = vehicle.requestWaiters.filter((w) => w !== waiter);
      reject(new Error(`no mission request for item ${seq}`));
    }, ackTimeoutMs);
    const waiter: SeqWaiter = { seq, resolve, reject, timer };
    vehicle.requestWaiters.push(waiter);
  });

  const waitMissionAck = (vehicle: Vehicle) => new Promise<number>((resolve, reject) => {
    if (vehicle.missionAckInbox.length) { resolve(vehicle.missionAckInbox.shift()!); return; }
    const timer = setTimeout(() => {
      vehicle.missionAckWaiters = vehicle.missionAckWaiters.filter((w) => w !== waiter);
      reject(new Error('no mission ack'));
    }, ackTimeoutMs);
    const waiter: TypeWaiter = { resolve, reject, timer };
    vehicle.missionAckWaiters.push(waiter);
  });

  const targetOf = (vehicle: Vehicle) => vehicle.observedSystemId ?? vehicle.systemId ?? 0;

  const runCommand = async (sock: dgram.Socket, vehicle: Vehicle, command: number, params: readonly number[]) => {
    const target = targetOf(vehicle);
    if (target < 1) throw new Error('vehicle system id unknown');
    // MAVLink replies carry no request id. One that is already buffered answers an earlier send
    // (typically a late ACK after a timeout) and must not be taken as the answer to this one.
    vehicle.ackInbox = vehicle.ackInbox.filter((a) => a.command !== command);
    send(sock, vehicle, MSG.COMMAND_LONG, commandLongPayload(command, target, AUTOPILOT_COMPONENT_ID, params));
    const result = await waitAck(vehicle, command);
    if (result !== MAV_RESULT_ACCEPTED && result !== MAV_RESULT_IN_PROGRESS) {
      throw new Error(`command ${command} rejected by vehicle (${result})`);
    }
  };

  /**
   * The plan was made before the first send, and every step waits on the vehicle. An abort, recall,
   * return or lost report may have landed meanwhile; nothing that advances the flight may follow it.
   */
  const assertStillWanted = (body: CommandBody, aircraftId: string, step: Px4Action['op']) => {
    const mission = one(db, 'SELECT status FROM missions WHERE id = ?', body.missionId);
    const aircraft = one(db, 'SELECT state, mission_id FROM aircraft WHERE id = ?', aircraftId);
    let why: string | null = null;
    if (mission?.status !== 'active') why = `mission is ${mission?.status ?? 'missing'}`;
    else if (aircraft?.mission_id !== body.missionId) why = 'aircraft left the mission';
    else if (aircraft?.state !== 'launching' && aircraft?.state !== 'airborne') why = `aircraft is ${aircraft?.state}`;
    if (why) throw new Error(`stopped before ${step}: ${why}`);
  };

  const execute = async (sock: dgram.Socket, vehicle: Vehicle, body: CommandBody, aircraftId: string, actions: Px4Action[]) => {
    for (const action of actions) {
      if (stopped) throw new Error('bridge closed');
      if (action.op !== 'rtl' && action.op !== 'land') assertStillWanted(body, aircraftId, action.op);
      if (action.op === 'set_home') {
        await runCommand(sock, vehicle, CMD.DO_SET_HOME, [0, 0, 0, 0, action.lat, action.lon, action.altM]);
      } else if (action.op === 'arm') {
        // param2 stays 0. The PX4 force-arm magic number is intentionally not used.
        await runCommand(sock, vehicle, CMD.COMPONENT_ARM_DISARM, [1, 0, 0, 0, 0, 0, 0]);
      } else if (action.op === 'takeoff') {
        await runCommand(sock, vehicle, CMD.NAV_TAKEOFF, [0, 0, 0, 0, 0, 0, action.altM]);
      } else if (action.op === 'rtl') {
        await runCommand(sock, vehicle, CMD.NAV_RTL, [0, 0, 0, 0, 0, 0, 0]);
      } else if (action.op === 'land') {
        await runCommand(sock, vehicle, CMD.NAV_LAND, [0, 0, 0, 0, 0, 0, 0]);
      } else if (action.op === 'start_mission') {
        await runCommand(sock, vehicle, CMD.DO_SET_MODE, [
          MAV_MODE_FLAG_CUSTOM_MODE_ENABLED, PX4_MAIN_MODE_AUTO, PX4_SUB_MODE_AUTO_MISSION, 0, 0, 0, 0,
        ]);
      } else if (action.op === 'upload') {
        const target = targetOf(vehicle);
        if (target < 1) throw new Error('vehicle system id unknown');
        vehicle.requestInbox = []; // left over from an earlier upload, see runCommand
        vehicle.missionAckInbox = [];
        send(sock, vehicle, MSG.MISSION_COUNT, missionCountPayload(action.items.length, target, AUTOPILOT_COMPONENT_ID));
        for (let seq = 0; seq < action.items.length; seq++) {
          await waitRequest(vehicle, seq);
          const item = action.items[seq];
          send(sock, vehicle, MSG.MISSION_ITEM_INT, missionItemIntPayload({ seq, lat: item.lat, lon: item.lon, altM: item.altM, targetSystem: target }));
        }
        const ack = await waitMissionAck(vehicle);
        if (ack !== MAV_MISSION_ACCEPTED) throw new Error(`mission upload rejected (${ack})`);
      }
    }
  };

  const onPacket = (sock: EndpointSock, msg: Buffer, rinfo: dgram.RemoteInfo) => {
    for (const frame of decodeDatagram(msg)) {
      if (frame.systemId === 0 || frame.systemId === GCS_SYSTEM_ID) continue;
      const vehicle = matchVehicle(sock, frame.systemId);
      if (!vehicle) continue;
      if (vehicle.observedSystemId == null) vehicle.observedSystemId = frame.systemId;
      if (vehicle.peer == null) vehicle.peer = { address: rinfo.address.replace(/^::ffff:/, ''), port: rinfo.port };
      vehicle.lastSeenMs = Date.now();
      if (frame.messageId === MSG.SYS_STATUS) {
        const battery = readBatteryRemaining(frame.payload);
        if (battery != null && battery >= 0 && battery <= 100) vehicle.batteryPct = battery;
      } else if (frame.messageId === MSG.GLOBAL_POSITION_INT) {
        const pos = readGlobalPosition(frame.payload);
        if (pos && pos.lat >= -90 && pos.lat <= 90 && pos.lon >= -180 && pos.lon <= 180
          // Same bounds as the HTTP telemetry schema: INT32_MAX ("unknown") would decode to ~2.1e6 m.
          && pos.relativeAltM >= -100 && pos.relativeAltM <= 10_000) {
          vehicle.position = { lat: pos.lat, lon: pos.lon, altM: pos.relativeAltM };
          ingestPosition(vehicle);
        }
      } else if (frame.messageId === MSG.COMMAND_ACK) {
        const ack = readCommandAck(frame.payload);
        if (!ack) continue;
        const waiter = vehicle.ackWaiters.find((w) => w.command === ack.command);
        if (waiter) {
          clearTimeout(waiter.timer);
          vehicle.ackWaiters = vehicle.ackWaiters.filter((w) => w !== waiter);
          waiter.resolve(ack.result);
        } else if (vehicle.ackInbox.length < 20) vehicle.ackInbox.push(ack);
      } else if (frame.messageId === MSG.MISSION_REQUEST || frame.messageId === MSG.MISSION_REQUEST_INT) {
        const req = readMissionRequest(frame.payload);
        if (!req) continue;
        const waiter = vehicle.requestWaiters.find((w) => w.seq === req.seq);
        if (waiter) {
          clearTimeout(waiter.timer);
          vehicle.requestWaiters = vehicle.requestWaiters.filter((w) => w !== waiter);
          waiter.resolve();
        } else if (vehicle.requestInbox.length < 20) vehicle.requestInbox.push(req.seq);
      } else if (frame.messageId === MSG.MISSION_ACK) {
        const ack = readMissionAck(frame.payload);
        if (!ack) continue;
        const waiter = vehicle.missionAckWaiters.shift();
        if (waiter) { clearTimeout(waiter.timer); waiter.resolve(ack.type); }
        else if (vehicle.missionAckInbox.length < 8) vehicle.missionAckInbox.push(ack.type);
      }
    }
  };

  const ingestPosition = (vehicle: Vehicle) => {
    const pos = vehicle.position;
    if (!pos) return;
    const nowMs = Date.now();
    if (vehicle.lastIngestMs && nowMs - vehicle.lastIngestMs < telemetryMinIntervalMs) return;
    try {
      const row = one(db, 'SELECT state, battery_pct, mission_id FROM aircraft WHERE id = ?', vehicle.aircraftId);
      if (!row || !['launching', 'airborne', 'returning'].includes(row.state)) return;
      // A PX4 on the bench reports GPS before it has left the Flower. Promote to airborne
      // only after the launch command was actually sent and the vehicle has climbed.
      if (row.state === 'launching') {
        if (pos.altM < CLIMB_ALT_M) return;
        if (launchOutcome(db, vehicle.aircraftId, row.mission_id) !== 'sent') return;
      }
      const battery = vehicle.batteryPct;
      const batteryPct = battery != null && battery >= 0 && battery <= 100 ? battery : Number(row.battery_pct);
      vehicle.lastIngestMs = nowMs;
      ingestTelemetry(db, PX4_PRINCIPAL, [{
        aircraftId: vehicle.aircraftId, lat: pos.lat, lon: pos.lon, altM: pos.altM, batteryPct,
      }]);
    } catch (err) {
      log({ err: (err as Error).message, aircraftId: vehicle.aircraftId }, 'px4 telemetry ingest failed');
    }
  };

  const openSocket = (link: Px4Link) => new Promise<dgram.Socket>((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const onError = (err: Error) => reject(err);
    socket.once('error', onError);
    const host = link.mode === 'udpin' ? link.host : (link.host === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0');
    const port = link.mode === 'udpin' ? link.port : 0;
    socket.bind(port, host, () => {
      socket.off('error', onError);
      socket.on('error', (err) => log({ err: err.message, endpoint: link.endpoint }, 'px4 socket error'));
      resolve(socket);
    });
  });

  const syncLinks = async () => {
    const links = listPx4Links(db).filter((link) => {
      if (opts.allowRemote || link.host === '127.0.0.1') return true;
      log({ endpoint: link.endpoint }, 'skipping remote px4 link; FP_PX4_ALLOW_REMOTE is off');
      return false;
    });
    const byEndpoint = new Map<string, Px4Link[]>();
    for (const link of links) {
      const group = byEndpoint.get(link.endpoint) ?? [];
      group.push(link);
      byEndpoint.set(link.endpoint, group);
    }
    for (const [endpoint, sock] of sockets) {
      if (byEndpoint.has(endpoint)) continue;
      for (const vehicle of sock.vehicles.values()) failVehicle(vehicle, 'link removed');
      sock.socket.close();
      sockets.delete(endpoint);
    }
    for (const [endpoint, group] of byEndpoint) {
      let sock = sockets.get(endpoint);
      if (!sock) {
        try {
          const socket = await openSocket(group[0]);
          sock = { socket, vehicles: new Map() };
          socket.on('message', (msg, rinfo) => onPacket(sock!, msg, rinfo));
          sockets.set(endpoint, sock);
        } catch (err) {
          log({ err: (err as Error).message, endpoint }, 'px4 bind failed');
          continue;
        }
      }
      const liveIds = new Set(group.map((l) => l.id));
      for (const [id, vehicle] of sock.vehicles) {
        if (liveIds.has(id)) continue;
        failVehicle(vehicle, 'link removed');
        sock.vehicles.delete(id);
      }
      for (const link of group) {
        const existing = sock.vehicles.get(link.id);
        if (existing) {
          existing.systemId = link.systemId;
          existing.aircraftId = link.aircraftId;
          continue;
        }
        sock.vehicles.set(link.id, {
          linkId: link.id,
          aircraftId: link.aircraftId,
          endpoint: link.endpoint,
          systemId: link.systemId,
          observedSystemId: null,
          peer: link.mode === 'udpout' ? { address: link.host, port: link.port } : null,
          seq: 0,
          lastSeenMs: null,
          batteryPct: null,
          position: null,
          lastIngestMs: 0,
          tail: Promise.resolve(),
          ackWaiters: [],
          ackInbox: [],
          requestWaiters: [],
          requestInbox: [],
          missionAckWaiters: [],
          missionAckInbox: [],
        });
      }
    }
  };

  const beat = () => {
    if (stopped) return;
    const payload = gcsHeartbeatPayload();
    for (const sock of sockets.values()) {
      for (const vehicle of sock.vehicles.values()) {
        if (!vehicle.peer) continue;
        try { send(sock.socket, vehicle, MSG.HEARTBEAT, payload); } catch { /* closed or unreachable */ }
      }
    }
  };

  const poll = () => {
    if (stopped) return;
    try {
      const cutoff = new Date(Date.now() - LOOKBACK_MS).toISOString();
      const rows = all(db, 'SELECT * FROM station_commands WHERE created_at > ? ORDER BY counter ASC', cutoff);
      for (const row of rows) {
        let body: CommandBody;
        try { body = JSON.parse(row.body) as CommandBody; } catch { continue; }
        const command: SignedCommand = { body, sig: row.sig };
        for (const aircraftId of body.aircraftIds) {
          const key = `${body.id}:${aircraftId}`;
          if (inFlight.has(key)) continue;
          if (one(db, 'SELECT 1 FROM px4_dispatches WHERE command_id = ? AND aircraft_id = ?', body.id, aircraftId)) continue;
          const vehicle = vehicleFor(aircraftId);
          inFlight.add(key);
          const job = async () => {
            try {
              const outcome = consider(command, aircraftId, vehicle);
              if (outcome.disposition === 'defer') return;
              if (outcome.disposition === 'reject') {
                finish(command, aircraftId, 'rejected', outcome.reason);
                return;
              }
              if (!vehicle) {
                finish(command, aircraftId, 'rejected', 'no px4 link');
                return;
              }
              const sock = socketFor(vehicle);
              if (!sock) {
                finish(command, aircraftId, 'rejected', 'link socket is down', true);
                return;
              }
              await execute(sock, vehicle, command.body, aircraftId, outcome.actions);
              finish(command, aircraftId, 'sent', outcome.actions.map((a) => a.op).join(','));
            } catch (err) {
              finish(command, aircraftId, 'rejected', (err as Error).message, true);
            } finally {
              inFlight.delete(key);
            }
          };
          if (vehicle) {
            const run = vehicle.tail.then(job, job);
            vehicle.tail = run.then(() => undefined, () => undefined);
          } else {
            void job();
          }
        }
      }
    } catch (err) {
      log({ err: (err as Error).message }, 'px4 poll failed');
    }
  };

  const consider = (command: SignedCommand, aircraftId: string, vehicle: Vehicle | null) => {
    const signer = signerFor(db);
    const verify = verifyCommand(signer.publicKeyPem, command, {
      stationId: command.body.stationId, lastCounter: 0, keyId: signer.keyId,
    });
    const aircraft = one(db, 'SELECT state, mission_id, station_id FROM aircraft WHERE id = ?', aircraftId);
    const missionRow = command.body.missionId ? one(db, 'SELECT * FROM missions WHERE id = ?', command.body.missionId) : undefined;
    const station = aircraft ? one(db, 'SELECT lat, lon FROM stations WHERE id = ?', aircraft.station_id) : undefined;
    const cells = missionRow && aircraft
      ? all(db, `SELECT lat, lon FROM mission_cells WHERE mission_id = ? AND aircraft_id = ? AND status = 'assigned' ORDER BY cell_id`,
        missionRow.id, aircraftId).map((c) => ({ lat: Number(c.lat), lon: Number(c.lon) }))
      : [];
    const launch = launchOutcome(db, aircraftId, command.body.missionId);
    const online = !!vehicle && vehicle.lastSeenMs != null && Date.now() - vehicle.lastSeenMs < ONLINE_MS && vehicle.peer != null;
    const input: PlanInput = {
      kind: command.body.kind,
      missionId: command.body.missionId,
      verify,
      linked: vehicle != null,
      online,
      aircraft: { state: aircraft?.state ?? 'missing', missionId: aircraft?.mission_id ?? null },
      mission: missionRow ? {
        status: missionRow.status,
        minAltM: missionRow.min_alt_m,
        maxAltM: missionRow.max_alt_m,
        area: JSON.parse(missionRow.area),
        noGo: JSON.parse(missionRow.no_go),
      } : null,
      station: station ? { lat: station.lat, lon: station.lon } : null,
      cells,
      launchSent: launch === 'sent',
      launchRejected: launch === 'rejected',
    };
    return planPx4Actions(input);
  };

  /** `alert`: a command that should have flown did not. Planner skips (expired, superseded) stay quiet. */
  const finish = (command: SignedCommand, aircraftId: string, status: 'sent' | 'rejected', detail: string, alert = false) => {
    if (one(db, 'SELECT 1 FROM px4_dispatches WHERE command_id = ? AND aircraft_id = ?', command.body.id, aircraftId)) return;
    const aircraft = one(db, 'SELECT station_id FROM aircraft WHERE id = ?', aircraftId);
    tx(db, () => {
      run(db, 'INSERT INTO px4_dispatches (command_id, aircraft_id, status, detail, created_at) VALUES (?,?,?,?,?)',
        command.body.id, aircraftId, status, detail, now());
      record(db, 'system', status === 'sent' ? 'px4.command_sent' : 'px4.command_rejected', {
        commandId: command.body.id,
        stationId: aircraft?.station_id ?? command.body.stationId,
        aircraftId,
        missionId: command.body.missionId,
        kind: command.body.kind,
        detail,
      });
      if (alert) alertCommandRejected(db, command.body, `PX4 did not carry it out: ${detail}`, aircraftId);
    });
  };

  const vehicleFor = (aircraftId: string): Vehicle | null => {
    for (const sock of sockets.values()) {
      for (const vehicle of sock.vehicles.values()) if (vehicle.aircraftId === aircraftId) return vehicle;
    }
    return null;
  };
  const socketFor = (vehicle: Vehicle): dgram.Socket | null => {
    for (const sock of sockets.values()) if (sock.vehicles.get(vehicle.linkId) === vehicle) return sock.socket;
    return null;
  };

  let ticking = false;
  const tick = async () => {
    if (stopped || ticking) return;
    ticking = true;
    try {
      await syncLinks();
      poll();
    } catch (err) {
      log({ err: (err as Error).message }, 'px4 sync failed');
    } finally {
      ticking = false;
    }
  };
  const heartbeats = setInterval(beat, 1_000);
  const polls = setInterval(() => { void tick(); }, pollMs);
  await tick();

  return {
    snapshot() {
      const out: VehicleSnapshot[] = [];
      for (const sock of sockets.values()) {
        for (const vehicle of sock.vehicles.values()) {
          out.push({
            linkId: vehicle.linkId,
            aircraftId: vehicle.aircraftId,
            endpoint: vehicle.endpoint,
            systemId: vehicle.systemId,
            observedSystemId: vehicle.observedSystemId,
            peer: vehicle.peer ? `${vehicle.peer.address}:${vehicle.peer.port}` : null,
            lastHeartbeatAt: vehicle.lastSeenMs ? new Date(vehicle.lastSeenMs).toISOString() : null,
            batteryPct: vehicle.batteryPct,
            position: vehicle.position,
          });
        }
      }
      return out;
    },
    async close() {
      stopped = true;
      clearInterval(heartbeats);
      clearInterval(polls);
      const pending: Promise<void>[] = [];
      for (const sock of sockets.values()) {
        for (const vehicle of sock.vehicles.values()) {
          failVehicle(vehicle, 'bridge closed');
          pending.push(vehicle.tail);
        }
        sock.socket.close();
      }
      sockets.clear();
      await Promise.allSettled(pending);
    },
  };
}

function matchVehicle(sock: EndpointSock, systemId: number): Vehicle | undefined {
  for (const vehicle of sock.vehicles.values()) {
    if (vehicle.systemId != null && vehicle.systemId === systemId) return vehicle;
  }
  for (const vehicle of sock.vehicles.values()) {
    if (vehicle.systemId == null && (vehicle.observedSystemId == null || vehicle.observedSystemId === systemId)) return vehicle;
  }
  return undefined;
}

function launchOutcome(db: DB, aircraftId: string, missionId: string | null): 'sent' | 'rejected' | 'pending' {
  if (!missionId) return 'pending';
  const rows = all(db, `SELECT d.status, c.body FROM px4_dispatches d
    JOIN station_commands c ON c.id = d.command_id
    WHERE d.aircraft_id = ? AND c.kind = 'launch' ORDER BY c.counter DESC`, aircraftId);
  for (const row of rows) {
    const body = JSON.parse(row.body) as CommandBody;
    if (body.missionId !== missionId) continue;
    return row.status === 'sent' ? 'sent' : 'rejected';
  }
  return 'pending';
}
