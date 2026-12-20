import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { all, now, one, openDb, run, tx, type DB } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { loadOrCreateSigner } from '../src/commands.ts';
import { pointInRing, type Ring } from '../src/geo.ts';
import { startPx4Bridge, type Px4Bridge } from '../src/px4/bridge.ts';
import { planPx4Actions, type PlanInput } from '../src/px4/plan.ts';
import {
  CMD, CRC_EXTRA, GCS_COMPONENT_ID, GCS_SYSTEM_ID, MSG,
  checksum, commandAckPayload, commandLongPayload, decodeDatagram, encodeFrame,
  globalPositionPayload, heartbeatPayload, missionAckPayload, missionRequestIntPayload,
  readCommandLong, readGlobalPosition, readMissionCount, readMissionItemInt, sysStatusPayload,
} from '../src/px4/mavlink.ts';

const area: Ring = [[0.001, 0], [0.01, 0], [0.01, 0.009], [0.001, 0.009]];
const noGo: Ring = [[0.001, 0], [0.003, 0], [0.003, 0.002], [0.001, 0.002]];

const verifyOk = { ok: true as const };

function plan(over: Partial<PlanInput> & Pick<PlanInput, 'kind'>): ReturnType<typeof planPx4Actions> {
  const missionId = 'mission-1';
  const base: PlanInput = {
    kind: over.kind,
    missionId,
    verify: verifyOk,
    linked: true,
    online: true,
    aircraft: { state: 'launching', missionId },
    mission: { status: 'active', minAltM: 30, maxAltM: 120, area, noGo: [] },
    station: { lat: 0, lon: 0 },
    cells: [{ lon: 0.006, lat: 0.005 }],
    launchSent: true,
    launchRejected: false,
  };
  return planPx4Actions({ ...base, ...over, mission: over.mission === undefined ? base.mission : over.mission });
}

test('mavlink v2 frames match independent golden vectors', () => {
  const heartbeat = encodeFrame({
    seq: 7, systemId: 1, componentId: 1, messageId: MSG.HEARTBEAT, crcExtra: CRC_EXTRA[MSG.HEARTBEAT],
    payload: heartbeatPayload({ type: 2, autopilot: 12, baseMode: 129, customMode: 0, systemStatus: 4 }),
  });
  assert.equal(heartbeat.toString('hex'), 'fd09000007010100000000000000020c810403203e');

  const arm = encodeFrame({
    seq: 1, systemId: GCS_SYSTEM_ID, componentId: GCS_COMPONENT_ID, messageId: MSG.COMMAND_LONG,
    crcExtra: CRC_EXTRA[MSG.COMMAND_LONG],
    payload: commandLongPayload(CMD.COMPONENT_ARM_DISARM, 1, 1, [1, 0, 0, 0, 0, 0, 0]),
  });
  // param2 (the second float) is 0. Force-arm is not encoded.
  assert.equal(arm.toString('hex'), 'fd21000001ffbe4c00000000803f00000000000000000000000000000000000000000000000090010101001bd3');
  const decoded = readCommandLong(arm.subarray(10, 43));
  assert.equal(decoded?.params[0], 1);
  assert.equal(decoded?.params[1], 0);

  const wrapped = Buffer.concat([Buffer.from([0x00, 0x11, 0xfe]), heartbeat]);
  const frames = decodeDatagram(wrapped);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].systemId, 1);
  assert.equal(frames[0].messageId, MSG.HEARTBEAT);

  const broken = Buffer.from(heartbeat);
  broken[broken.length - 1] ^= 0xff;
  assert.equal(decodeDatagram(broken).length, 0);

  const signed = Buffer.concat([heartbeat, Buffer.alloc(13, 7)]);
  signed[2] = 0x01;
  const len = signed[1];
  const crc = checksum(signed.subarray(1, 10 + len), CRC_EXTRA[MSG.HEARTBEAT]);
  signed[10 + len] = crc & 0xff;
  signed[11 + len] = (crc >> 8) & 0xff;
  const signedFrames = decodeDatagram(signed);
  assert.equal(signedFrames.length, 1);
  assert.equal(signedFrames[0].payload.length, 9);

  const position = Buffer.from('fd1c0000030101210000e80300004c52401c44f4170520a1070004290000000000000000ffffdf6b', 'hex');
  const fix = readGlobalPosition(decodeDatagram(position)[0].payload);
  assert.ok(fix);
  assert.ok(Math.abs(fix.lat - 47.397742) < 1e-6);
  assert.ok(Math.abs(fix.lon - 8.545594) < 1e-6);
  assert.equal(fix.relativeAltM, 10.5);
});

test('px4 plan refuses anything the mission gates have not already allowed', () => {
  const launch = plan({ kind: 'launch' });
  assert.equal(launch.disposition, 'send');
  if (launch.disposition === 'send') assert.deepEqual(launch.actions.map((a) => a.op), ['set_home', 'arm', 'takeoff']);

  assert.equal(plan({ kind: 'launch', mission: { status: 'approved', minAltM: 30, maxAltM: 120, area, noGo: [] } }).disposition, 'reject');
  assert.equal(plan({ kind: 'launch', aircraft: { state: 'ready', missionId: 'mission-1' } }).disposition, 'reject');
  assert.equal(plan({ kind: 'launch', verify: { ok: false, reason: 'bad_signature' } }).disposition, 'reject');
  assert.equal(plan({ kind: 'launch', verify: { ok: false, reason: 'expired' }, linked: false, online: false }).disposition, 'reject');
  assert.equal(plan({ kind: 'launch', linked: false }).disposition, 'defer');
  assert.equal(plan({ kind: 'launch', online: false }).disposition, 'defer');

  const task = plan({ kind: 'task', aircraft: { state: 'airborne', missionId: 'mission-1' } });
  assert.equal(task.disposition, 'send');
  if (task.disposition === 'send') {
    const upload = task.actions[0];
    assert.equal(upload.op, 'upload');
    if (upload.op === 'upload') assert.equal(upload.items[0].altM, 30);
    assert.equal(task.actions[1].op, 'start_mission');
  }
  assert.equal(plan({ kind: 'task', launchSent: false, launchRejected: false }).disposition, 'defer');
  assert.equal(plan({ kind: 'task', launchSent: false, launchRejected: true }).disposition, 'reject');
  assert.equal(plan({
    kind: 'task',
    mission: { status: 'active', minAltM: 30, maxAltM: 120, area, noGo: [noGo] },
    cells: [{ lon: 0.002, lat: 0.001 }],
  }).disposition, 'reject');
  assert.equal(plan({ kind: 'task', cells: Array.from({ length: 201 }, () => ({ lon: 0.006, lat: 0.005 })) }).disposition, 'reject');

  const recall = plan({ kind: 'recall', aircraft: { state: 'returning', missionId: 'mission-1' } });
  assert.deepEqual(recall.disposition === 'send' ? recall.actions : [], [{ op: 'rtl' }]);
  const abort = plan({ kind: 'abort', aircraft: { state: 'returning', missionId: 'mission-1' } });
  assert.deepEqual(abort.disposition === 'send' ? abort.actions : [], [{ op: 'land' }]);
  const back = plan({ kind: 'return', aircraft: { state: 'returning', missionId: 'mission-1' } });
  assert.deepEqual(back.disposition === 'send' ? back.actions : [], [{ op: 'rtl' }]);
});

test('px4 link routes keep agent keys and remote endpoints out', async () => {
  const db = openDb();
  const app = buildApp(db, { signer: loadOrCreateSigner() });
  const keys: Record<string, string> = {};
  tx(db, () => {
    keys.cmd = createApiKey(db, 'test', 'ada', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
    keys.agent = createApiKey(db, 'test', 'agent', 'agent').key;
    keys.aud = createApiKey(db, 'test', 'aud', 'auditor').key;
  });
  const call = (who: string | null, method: string, url: string, payload?: unknown) => app.inject({
    method: method as 'GET', url, payload: payload as never,
    headers: who ? { 'x-api-key': keys[who] } : {},
  });

  assert.equal((await call(null, 'GET', '/v1/px4')).statusCode, 401);
  assert.equal((await call(null, 'POST', '/v1/px4/command', { command: 400 })).statusCode, 404);

  const station = (await call('cmd', 'POST', '/v1/stations', { callsign: 'FLOWER-PX', kind: 'fixed', lat: 0, lon: 0, bayCount: 2 })).json();
  const aircraft = (await call('op', 'POST', '/v1/aircraft', { serial: 'PX-1', stationId: station.id, bay: 0 })).json();

  assert.equal((await call('agent', 'POST', '/v1/px4/links', { aircraftId: aircraft.id, endpoint: 'udpin://127.0.0.1:14540' })).statusCode, 403);
  assert.equal((await call('aud', 'POST', '/v1/px4/links', { aircraftId: aircraft.id, endpoint: 'udpin://127.0.0.1:14540' })).statusCode, 403);
  assert.equal((await call('op', 'POST', '/v1/px4/links', { aircraftId: aircraft.id, endpoint: 'udp://127.0.0.1:14540' })).statusCode, 400);
  assert.equal((await call('op', 'POST', '/v1/px4/links', { aircraftId: aircraft.id, endpoint: 'udpin://10.1.2.3:14540' })).statusCode, 400);
  assert.equal((await call('op', 'POST', '/v1/px4/links', { aircraftId: aircraft.id, endpoint: 'udpin://0.0.0.0:14540' })).statusCode, 400);

  const created = await call('op', 'POST', '/v1/px4/links', { aircraftId: aircraft.id, endpoint: 'udpin://localhost:14540', systemId: 1 });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().endpoint, 'udpin://127.0.0.1:14540');
  assert.equal((await call('op', 'POST', '/v1/px4/links', { aircraftId: aircraft.id, endpoint: 'udpin://127.0.0.1:14541' })).statusCode, 409);

  const status = (await call('agent', 'GET', '/v1/px4')).json();
  assert.equal(status.enabled, false);
  assert.equal(status.links.length, 1);
  assert.equal((await call('op', 'DELETE', `/v1/px4/links/${created.json().id}`)).statusCode, 204);
  assert.equal((await call('aud', 'GET', '/v1/px4')).json().links.length, 0);
  await app.close();
  db.close();
});

interface Fake {
  commands: { command: number; params: number[] }[];
  items: { lat: number; lon: number; altM: number }[];
  close: () => Promise<void>;
  setBattery: (pct: number) => void;
  setPosition: (lon: number, lat: number, altM: number) => void;
}

function startFake(bridgePort: number, systemId: number): Promise<Fake> {
  const socket = dgram.createSocket('udp4');
  const commands: Fake['commands'] = [];
  const items: Fake['items'] = [];
  let seq = 0;
  let missionCount = 0;
  let received = 0;
  let battery = 90;
  let lon = 0.006;
  let lat = 0.005;
  let altM = 0;

  const send = (messageId: number, payload: Buffer, port: number, address: string) => {
    const frame = encodeFrame({
      seq: seq & 0xff, systemId, componentId: 1, messageId, payload, crcExtra: CRC_EXTRA[messageId],
    });
    seq = (seq + 1) & 0xff;
    socket.send(frame, port, address);
  };

  socket.on('message', (msg, rinfo) => {
    for (const frame of decodeDatagram(msg)) {
      if (frame.messageId === MSG.HEARTBEAT) continue;
      if (frame.messageId === MSG.COMMAND_LONG) {
        const cmd = readCommandLong(frame.payload);
        if (!cmd) continue;
        commands.push({ command: cmd.command, params: cmd.params });
        send(MSG.COMMAND_ACK, commandAckPayload(cmd.command, 0), rinfo.port, rinfo.address);
      } else if (frame.messageId === MSG.MISSION_COUNT) {
        missionCount = readMissionCount(frame.payload)?.count ?? 0;
        received = 0;
        items.length = 0;
        send(MSG.MISSION_REQUEST_INT, missionRequestIntPayload(0, GCS_SYSTEM_ID, GCS_COMPONENT_ID), rinfo.port, rinfo.address);
      } else if (frame.messageId === MSG.MISSION_ITEM_INT) {
        const item = readMissionItemInt(frame.payload);
        if (item) items.push({ lat: item.lat, lon: item.lon, altM: item.altM });
        received++;
        if (received < missionCount) {
          send(MSG.MISSION_REQUEST_INT, missionRequestIntPayload(received, GCS_SYSTEM_ID, GCS_COMPONENT_ID), rinfo.port, rinfo.address);
        } else {
          send(MSG.MISSION_ACK, missionAckPayload(GCS_SYSTEM_ID, GCS_COMPONENT_ID, 0), rinfo.port, rinfo.address);
        }
      }
    }
  });

  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      socket.off('error', reject);
      const announce = () => {
        send(MSG.HEARTBEAT, heartbeatPayload({ type: 2, autopilot: 12, baseMode: 0, customMode: 0, systemStatus: 3 }), bridgePort, '127.0.0.1');
        send(MSG.SYS_STATUS, sysStatusPayload(battery), bridgePort, '127.0.0.1');
        send(MSG.GLOBAL_POSITION_INT, globalPositionPayload(lat, lon, altM), bridgePort, '127.0.0.1');
      };
      announce();
      const timer = setInterval(announce, 100);
      resolve({
        commands,
        items,
        setBattery: (pct) => { battery = pct; },
        setPosition: (nextLon, nextLat, nextAlt) => { lon = nextLon; lat = nextLat; altM = nextAlt; },
        close: () => new Promise((done) => { clearInterval(timer); socket.close(() => done()); }),
      });
    });
  });
}

test('swarm bridge flies only verified commands, and only the addressed vehicles', { timeout: 20_000 }, async () => {
  const db: DB = openDb();
  const signer = loadOrCreateSigner();
  const app: FastifyInstance = buildApp(db, { signer });
  const bridge: Px4Bridge = await startPx4Bridge(db, { allowRemote: false, pollMs: 25, ackTimeoutMs: 1000, telemetryMinIntervalMs: 20 });
  const keys: Record<string, string> = {};
  tx(db, () => {
    keys.cmdA = createApiKey(db, 'test', 'ada', 'commander').key;
    keys.cmdB = createApiKey(db, 'test', 'bea', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
    keys.agent = createApiKey(db, 'test', 'agent', 'agent').key;
  });
  const call = async (who: string, method: string, url: string, payload?: unknown) => {
    const res = await app.inject({ method: method as 'GET', url, payload: payload as never, headers: { 'x-api-key': keys[who] } });
    return { status: res.statusCode, body: res.body ? res.json() : null };
  };
  const ports = [18640, 18641, 18642];
  const fakes = await Promise.all(ports.map((port, i) => startFake(port, 1 + i)));
  const [fakeA, fakeB, fakeC] = fakes;

  const sent = (aircraftId: string, kind: string, status = 'sent') => !!one(db,
    `SELECT 1 FROM px4_dispatches d JOIN station_commands c ON c.id = d.command_id
     WHERE d.aircraft_id = ? AND c.kind = ? AND d.status = ?`, aircraftId, kind, status);

  try {
    const station = (await call('cmdA', 'POST', '/v1/stations', { callsign: 'FLOWER-SITL', kind: 'portable', lat: 0, lon: 0, bayCount: 4 })).body;
    keys.st = (await call('cmdA', 'POST', '/v1/keys', { name: 'flower', role: 'station', stationId: station.id })).body.key;
    await call('st', 'POST', `/v1/stations/${station.id}/heartbeat`, { status: 'online' });
    const aircraft = [];
    for (let i = 0; i < 3; i++) {
      const row = (await call('op', 'POST', '/v1/aircraft', { serial: `PX-${i}`, stationId: station.id, bay: i })).body;
      aircraft.push(row.id as string);
      await call('st', 'POST', `/v1/aircraft/${row.id}/status`, { batteryPct: i === 2 ? 40 : 100, state: 'ready' });
      const link = await call('op', 'POST', '/v1/px4/links', {
        aircraftId: row.id, endpoint: `udpin://127.0.0.1:${ports[i]}`, systemId: 1 + i,
      });
      assert.equal(link.status, 201, JSON.stringify(link.body));
    }
    const [a, b, c] = aircraft;

    const waitFor = async (label: string, pred: () => boolean) => {
      const start = Date.now();
      while (!pred()) {
        if (Date.now() - start > 8_000) {
          const rows = all(db, 'SELECT d.status, d.detail, c.kind, d.aircraft_id FROM px4_dispatches d JOIN station_commands c ON c.id = d.command_id');
          throw new Error(`${label}; dispatches=${JSON.stringify(rows)} commandsA=${fakeA.commands.map((x) => x.command)} B=${fakeB.commands.map((x) => x.command)} C=${fakeC.commands.map((x) => x.command)}`);
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await waitFor('heartbeats', () => bridge.snapshot().filter((v) => v.lastHeartbeatAt).length === 3);

    const forged = randomUUID();
    const body = {
      v: 1, id: forged, keyId: signer.keyId, stationId: station.id, counter: 1, kind: 'launch',
      missionId: null, aircraftIds: [a], params: {}, issuedAt: now(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    run(db, 'INSERT INTO station_commands (id, station_id, counter, kind, body, sig, created_at) VALUES (?,?,?,?,?,?,?)',
      forged, station.id, 1, 'launch', JSON.stringify(body), 'not-a-signature', body.issuedAt);
    await waitFor('forged command rejected', () => sent(a, 'launch', 'rejected'));
    assert.equal(fakeA.commands.length, 0);
    assert.equal(fakeB.commands.length, 0);
    assert.equal(fakeC.commands.length, 0);

    const mission = (await call('op', 'POST', '/v1/missions', {
      name: 'px4 swarm', stationId: station.id, area, noGo: [noGo], minAltM: 30, maxAltM: 120,
      maxDurationS: 1800, cellSizeM: 250, requestedAircraft: 2,
    })).body;
    await call('op', 'POST', `/v1/missions/${mission.id}/submit`);
    assert.equal((await call('op', 'POST', `/v1/missions/${mission.id}/launch`)).status, 409);
    assert.equal((await call('cmdA', 'POST', `/v1/missions/${mission.id}/approve`)).status, 200);
    assert.equal(fakeA.commands.length, 0, 'approval alone must not arm a vehicle');

    const launched = await call('op', 'POST', `/v1/missions/${mission.id}/launch`);
    assert.equal(launched.status, 200, JSON.stringify(launched.body));
    await waitFor('launch sent', () => sent(a, 'launch') && sent(b, 'launch'));
    await waitFor('task sent', () => sent(a, 'task') && sent(b, 'task'));

    const saw = (fake: Fake, command: number) => fake.commands.some((c) => c.command === command);
    for (const fake of [fakeA, fakeB]) {
      assert.equal(saw(fake, CMD.DO_SET_HOME), true);
      assert.equal(saw(fake, CMD.COMPONENT_ARM_DISARM), true);
      assert.equal(saw(fake, CMD.NAV_TAKEOFF), true);
      assert.equal(saw(fake, CMD.DO_SET_MODE), true);
      const arm = fake.commands.find((c) => c.command === CMD.COMPONENT_ARM_DISARM);
      assert.equal(arm?.params[1], 0);
      const takeoff = fake.commands.find((c) => c.command === CMD.NAV_TAKEOFF);
      assert.equal(takeoff?.params[6], 30);
      assert.ok(fake.items.length > 0);
      for (const item of fake.items) {
        assert.equal(item.altM, 30);
        assert.equal(pointInRing([item.lon, item.lat], noGo), false);
        assert.equal(pointInRing([item.lon, item.lat], area), true);
      }
    }
    assert.equal(fakeC.commands.length, 0, 'the aircraft left on the pad gets no MAVLink');
    assert.equal((await call('op', 'GET', `/v1/aircraft/${c}`)).body.state, 'ready');

    fakeA.setPosition(0.006, 0.005, 0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await call('op', 'GET', `/v1/aircraft/${a}`)).body.state, 'launching', 'bench GPS must not count as airborne');
    fakeA.setPosition(0.006, 0.005, 2_000_000);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await call('op', 'GET', `/v1/aircraft/${a}`)).body.state, 'launching', 'an out-of-range altitude must not count as a climb');
    assert.equal(one(db, 'SELECT COUNT(*) AS n FROM telemetry WHERE alt_m > 10000')!.n, 0);
    fakeA.setPosition(0.006, 0.005, 12);
    fakeB.setPosition(0.007, 0.005, 12);
    await waitFor('airborne', () => (one(db, 'SELECT state FROM aircraft WHERE id = ?', a)!.state === 'airborne')
      && one(db, 'SELECT state FROM aircraft WHERE id = ?', b)!.state === 'airborne');

    fakeA.setBattery(10);
    await waitFor('rtl after low battery', () => saw(fakeA, CMD.NAV_RTL));
    assert.equal(saw(fakeB, CMD.NAV_RTL), false);
    assert.equal((await call('op', 'GET', `/v1/aircraft/${a}`)).body.state, 'returning');

    assert.equal((await call('agent', 'POST', `/v1/missions/${mission.id}/abort`, { reason: 'weather' })).status, 200);
    await waitFor('land on abort', () => saw(fakeB, CMD.NAV_LAND));
    assert.equal(saw(fakeA, CMD.NAV_LAND), false, 'the aircraft already returning is not also told to land');
    assert.equal(fakeC.commands.length, 0);
  } finally {
    await bridge.close();
    await Promise.all(fakes.map((f) => f.close()));
    await app.close();
    db.close();
  }
});
