import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { all, one, openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { loadOrCreateSigner } from '../src/commands.ts';
import { startPx4Bridge } from '../src/px4/bridge.ts';
import {
  CMD, CRC_EXTRA, GCS_COMPONENT_ID, GCS_SYSTEM_ID, MSG,
  commandAckPayload, decodeDatagram, encodeFrame, heartbeatPayload, missionAckPayload, readCommandLong,
} from '../src/px4/mavlink.ts';

const ACCEPTED = 0;
const DENIED = 2;

/** A vehicle that answers commands as told, and can emit replies nobody is waiting for. */
function startVehicle(bridgePort: number, systemId: number, refuse: number[]) {
  const socket = dgram.createSocket('udp4');
  const commands: number[] = [];
  let seq = 0;
  const send = (messageId: number, payload: Buffer) => {
    const frame = encodeFrame({ seq: seq++ & 0xff, systemId, componentId: 1, messageId, payload, crcExtra: CRC_EXTRA[messageId] });
    socket.send(frame, bridgePort, '127.0.0.1');
  };
  socket.on('message', (msg) => {
    for (const frame of decodeDatagram(msg)) {
      if (frame.messageId === MSG.COMMAND_LONG) {
        const cmd = readCommandLong(frame.payload);
        if (!cmd) continue;
        commands.push(cmd.command);
        send(MSG.COMMAND_ACK, commandAckPayload(cmd.command, refuse.includes(cmd.command) ? DENIED : ACCEPTED));
      } else if (frame.messageId === MSG.MISSION_COUNT) {
        send(MSG.MISSION_ACK, missionAckPayload(GCS_SYSTEM_ID, GCS_COMPONENT_ID, 1)); // refuse the upload
      }
    }
  });
  const announce = () => send(MSG.HEARTBEAT, heartbeatPayload({ type: 2, autopilot: 12, baseMode: 0, customMode: 0, systemStatus: 3 }));
  return new Promise<{
    commands: number[]; send: typeof send; close: () => Promise<void>;
  }>((resolve) => {
    socket.bind(0, '127.0.0.1', () => {
      announce();
      const timer = setInterval(announce, 100);
      resolve({ commands, send, close: () => new Promise((done) => { clearInterval(timer); socket.close(() => done()); }) });
    });
  });
}

test('a reply left over from an earlier exchange cannot approve a later command or upload', { timeout: 20_000 }, async () => {
  const db = openDb();
  const app = buildApp(db, { signer: loadOrCreateSigner() });
  const bridge = await startPx4Bridge(db, { allowRemote: false, pollMs: 25, ackTimeoutMs: 1000 });
  const keys: Record<string, string> = {};
  tx(db, () => {
    keys.cmd = createApiKey(db, 'test', 'ada', 'commander').key;
    keys.op = createApiKey(db, 'test', 'oscar', 'operator').key;
  });
  const call = async (who: string, url: string, payload?: unknown) => {
    const res = await app.inject({ method: 'POST', url, payload: payload as never, headers: { 'x-api-key': keys[who] } });
    assert.ok(res.statusCode < 300, `${url}: ${res.body}`);
    return res.json();
  };
  const ports = [18660, 18661];
  const noArm = await startVehicle(ports[0], 1, [CMD.COMPONENT_ARM_DISARM]);
  const noUpload = await startVehicle(ports[1], 2, []);
  const waitFor = async (label: string, pred: () => boolean) => {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > 8_000) throw new Error(`timed out: ${label}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const dispatch = (aircraftId: string, kind: string) => one(db,
    `SELECT d.status, d.detail FROM px4_dispatches d JOIN station_commands c ON c.id = d.command_id
     WHERE d.aircraft_id = ? AND c.kind = ?`, aircraftId, kind);

  try {
    const station = await call('cmd', '/v1/stations', { callsign: 'FLOWER-ACK', kind: 'fixed', lat: 0, lon: 0, bayCount: 2 });
    keys.st = (await call('cmd', '/v1/keys', { name: 'flower', role: 'station', stationId: station.id })).key;
    await call('st', `/v1/stations/${station.id}/heartbeat`, { status: 'online' });
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const row = await call('op', '/v1/aircraft', { serial: `ACK-${i}`, stationId: station.id, bay: i });
      ids.push(row.id);
      await call('st', `/v1/aircraft/${row.id}/status`, { batteryPct: 100, state: 'ready' });
      await call('op', '/v1/px4/links', { aircraftId: row.id, endpoint: `udpin://127.0.0.1:${ports[i]}`, systemId: i + 1 });
    }
    await waitFor('heartbeats', () => bridge.snapshot().filter((v) => v.lastHeartbeatAt).length === 2);

    // Late "accepted" replies arriving while nothing is waiting for them.
    noArm.send(MSG.COMMAND_ACK, commandAckPayload(CMD.COMPONENT_ARM_DISARM, ACCEPTED));
    noUpload.send(MSG.MISSION_ACK, missionAckPayload(GCS_SYSTEM_ID, GCS_COMPONENT_ID, ACCEPTED));
    await new Promise((r) => setTimeout(r, 150));

    const mission = await call('op', '/v1/missions', {
      name: 'stale ack', stationId: station.id, area: [[0.001, 0], [0.01, 0], [0.01, 0.009], [0.001, 0.009]],
      minAltM: 30, maxAltM: 120, maxDurationS: 1800, cellSizeM: 250, requestedAircraft: 2,
    });
    await call('op', `/v1/missions/${mission.id}/submit`);
    await call('cmd', `/v1/missions/${mission.id}/approve`);
    await call('op', `/v1/missions/${mission.id}/launch`);
    await waitFor('dispatches', () => !!dispatch(ids[0], 'launch') && !!dispatch(ids[1], 'task'));

    assert.equal(dispatch(ids[0], 'launch')!.status, 'rejected');
    assert.equal(noArm.commands.includes(CMD.NAV_TAKEOFF), false, 'a refused arm must not be followed by takeoff');
    assert.equal(dispatch(ids[1], 'launch')!.status, 'sent');
    assert.equal(dispatch(ids[1], 'task')!.status, 'rejected');
    // Both refusals by the vehicle reach the operators, not only the ledger.
    const alerted = all(db, `SELECT aircraft_id FROM alerts WHERE kind = 'command_rejected' ORDER BY id`).map((r) => r.aircraft_id);
    assert.deepEqual(alerted, [ids[0], ids[1]]);
    assert.equal(noUpload.commands.includes(CMD.DO_SET_MODE), false, 'a refused upload must not start a mission');
  } finally {
    await bridge.close();
    await Promise.all([noArm.close(), noUpload.close()]);
    await app.close();
    db.close();
  }
});
