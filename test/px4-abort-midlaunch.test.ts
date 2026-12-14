import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { one, openDb, tx } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createApiKey } from '../src/auth.ts';
import { loadOrCreateSigner } from '../src/commands.ts';
import { startPx4Bridge } from '../src/px4/bridge.ts';
import {
  CMD, CRC_EXTRA, MSG, commandAckPayload, decodeDatagram, encodeFrame, heartbeatPayload, readCommandLong,
} from '../src/px4/mavlink.ts';

const ACCEPTED = 0;

/** A vehicle that accepts every command but holds back the answer to arm until told. */
function startVehicle(bridgePort: number) {
  const socket = dgram.createSocket('udp4');
  const commands: number[] = [];
  let seq = 0;
  const send = (messageId: number, payload: Buffer) => {
    const frame = encodeFrame({ seq: seq++ & 0xff, systemId: 1, componentId: 1, messageId, payload, crcExtra: CRC_EXTRA[messageId] });
    socket.send(frame, bridgePort, '127.0.0.1');
  };
  const ack = (command: number) => send(MSG.COMMAND_ACK, commandAckPayload(command, ACCEPTED));
  socket.on('message', (msg) => {
    for (const frame of decodeDatagram(msg)) {
      if (frame.messageId !== MSG.COMMAND_LONG) continue;
      const cmd = readCommandLong(frame.payload);
      if (!cmd) continue;
      commands.push(cmd.command);
      if (cmd.command !== CMD.COMPONENT_ARM_DISARM) ack(cmd.command);
    }
  });
  const announce = () => send(MSG.HEARTBEAT, heartbeatPayload({ type: 2, autopilot: 12, baseMode: 0, customMode: 0, systemStatus: 3 }));
  return new Promise<{ commands: number[]; ackArm: () => void; close: () => Promise<void> }>((resolve) => {
    socket.bind(0, '127.0.0.1', () => {
      announce();
      const timer = setInterval(announce, 100);
      resolve({
        commands,
        ackArm: () => ack(CMD.COMPONENT_ARM_DISARM),
        close: () => new Promise((done) => { clearInterval(timer); socket.close(() => done()); }),
      });
    });
  });
}

test('an abort that arrives while the vehicle is arming stops the takeoff', { timeout: 30_000 }, async () => {
  const db = openDb();
  const app = buildApp(db, { signer: loadOrCreateSigner() });
  const bridge = await startPx4Bridge(db, { allowRemote: false, pollMs: 25, ackTimeoutMs: 5000 });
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
  const port = 18662;
  const vehicle = await startVehicle(port);
  const waitFor = async (label: string, pred: () => boolean) => {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > 8_000) throw new Error(`timed out: ${label}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const dispatch = (kind: string) => one(db,
    `SELECT d.status, d.detail FROM px4_dispatches d JOIN station_commands c ON c.id = d.command_id WHERE c.kind = ?`, kind);

  try {
    const station = await call('cmd', '/v1/stations', { callsign: 'FLOWER-ABORT', kind: 'fixed', lat: 0, lon: 0, bayCount: 1 });
    keys.st = (await call('cmd', '/v1/keys', { name: 'flower', role: 'station', stationId: station.id })).key;
    await call('st', `/v1/stations/${station.id}/heartbeat`, { status: 'online' });
    const aircraft = await call('op', '/v1/aircraft', { serial: 'ABORT-0', stationId: station.id, bay: 0 });
    await call('st', `/v1/aircraft/${aircraft.id}/status`, { batteryPct: 100, state: 'ready' });
    await call('op', '/v1/px4/links', { aircraftId: aircraft.id, endpoint: `udpin://127.0.0.1:${port}`, systemId: 1 });
    await waitFor('heartbeat', () => bridge.snapshot().some((v) => v.lastHeartbeatAt));

    const mission = await call('op', '/v1/missions', {
      name: 'abort while arming', stationId: station.id, area: [[0.001, 0], [0.01, 0], [0.01, 0.009], [0.001, 0.009]],
      minAltM: 30, maxAltM: 120, maxDurationS: 1800, cellSizeM: 250, requestedAircraft: 1,
    });
    await call('op', `/v1/missions/${mission.id}/submit`);
    await call('cmd', `/v1/missions/${mission.id}/approve`);
    await call('op', `/v1/missions/${mission.id}/launch`);
    await waitFor('arm sent', () => vehicle.commands.includes(CMD.COMPONENT_ARM_DISARM));

    await call('op', `/v1/missions/${mission.id}/abort`, { reason: 'person on the pad' });
    vehicle.ackArm();
    await waitFor('dispatches', () => !!dispatch('launch') && !!dispatch('abort'));

    assert.equal(vehicle.commands.includes(CMD.NAV_TAKEOFF), false, 'no takeoff after the abort');
    assert.equal(dispatch('launch')!.status, 'rejected');
    assert.match(dispatch('launch')!.detail as string, /stopped before takeoff/);
    assert.equal(dispatch('abort')!.status, 'sent');
    assert.ok(vehicle.commands.includes(CMD.NAV_LAND));
  } finally {
    await bridge.close();
    await vehicle.close();
    await app.close();
    db.close();
  }
});
