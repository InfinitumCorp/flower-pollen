/**
 * MAVLink v2 framing for the messages the fleet bridge sends and reads.
 *
 * This is an original codec for the published MAVLink v2 wire format (frame layout,
 * X.25 checksum, and the common-message field order). It is not pymavlink, node-mavlink,
 * or MAVSDK. Those libraries are LGPL, which this repo does not take as a dependency.
 * PX4-Autopilot itself stays an external BSD-3-Clause program; see docs/px4.md.
 *
 * CRC extras below are the interoperability constants published with the MAVLink
 * common/standard dialects (they are the checksum of each message name and its
 * non-extension fields). Payload offsets follow the dialect rule: non-extension
 * fields ordered largest type first, XML order within a size.
 */
export const MSG = {
  HEARTBEAT: 0,
  SYS_STATUS: 1,
  SET_MODE: 11,
  GLOBAL_POSITION_INT: 33,
  MISSION_REQUEST: 40,
  MISSION_COUNT: 44,
  MISSION_ACK: 47,
  MISSION_REQUEST_INT: 51,
  MISSION_ITEM_INT: 73,
  COMMAND_LONG: 76,
  COMMAND_ACK: 77,
} as const;

/** crc_extra byte for each message id we checksum. Unknown ids are length-skipped. */
export const CRC_EXTRA: Record<number, number> = {
  [MSG.HEARTBEAT]: 50,
  [MSG.SYS_STATUS]: 124,
  [MSG.SET_MODE]: 89,
  [MSG.GLOBAL_POSITION_INT]: 104,
  [MSG.MISSION_REQUEST]: 230,
  [MSG.MISSION_COUNT]: 221,
  [MSG.MISSION_ACK]: 153,
  [MSG.MISSION_REQUEST_INT]: 196,
  [MSG.MISSION_ITEM_INT]: 38,
  [MSG.COMMAND_LONG]: 152,
  [MSG.COMMAND_ACK]: 143,
};

export const CMD = {
  NAV_WAYPOINT: 16,
  NAV_RTL: 20,
  NAV_LAND: 21,
  NAV_TAKEOFF: 22,
  DO_SET_MODE: 176,
  DO_SET_HOME: 179,
  COMPONENT_ARM_DISARM: 400,
} as const;

export const FRAME_GLOBAL_RELATIVE_ALT_INT = 6;
/** Conventional GCS system id. Vehicle ids we bind are 1..254. */
export const GCS_SYSTEM_ID = 255;
export const GCS_COMPONENT_ID = 190;
export const AUTOPILOT_COMPONENT_ID = 1;
export const MAV_MODE_FLAG_CUSTOM_MODE_ENABLED = 1;
/** PX4 custom main mode AUTO and sub-mode AUTO.MISSION. */
export const PX4_MAIN_MODE_AUTO = 4;
export const PX4_SUB_MODE_AUTO_MISSION = 4;
export const MAV_MISSION_ACCEPTED = 0;
export const MAV_RESULT_ACCEPTED = 0;
export const MAV_RESULT_IN_PROGRESS = 5;

const MAGIC = 0xfd;

export interface MavFrame {
  seq: number;
  systemId: number;
  componentId: number;
  messageId: number;
  payload: Buffer;
}

function crcAccumulate(byte: number, crc: number): number {
  let tmp = (byte ^ (crc & 0xff)) & 0xff;
  tmp = (tmp ^ (tmp << 4)) & 0xff;
  return ((crc >>> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >>> 4)) & 0xffff;
}

/** MAVLink X.25 CRC over the header (without magic) and payload, then crc_extra. */
export function checksum(headerAndPayload: Uint8Array, extra: number): number {
  let crc = 0xffff;
  for (const b of headerAndPayload) crc = crcAccumulate(b, crc);
  return crcAccumulate(extra & 0xff, crc);
}

export function encodeFrame(opts: {
  seq: number;
  systemId: number;
  componentId: number;
  messageId: number;
  payload: Buffer;
  crcExtra: number;
}): Buffer {
  const n = opts.payload.length;
  if (n > 255) throw new Error('mavlink payload longer than 255');
  const buf = Buffer.alloc(12 + n);
  buf[0] = MAGIC;
  buf[1] = n;
  buf[2] = 0;
  buf[3] = 0;
  buf[4] = opts.seq & 0xff;
  buf[5] = opts.systemId & 0xff;
  buf[6] = opts.componentId & 0xff;
  buf[7] = opts.messageId & 0xff;
  buf[8] = (opts.messageId >>> 8) & 0xff;
  buf[9] = (opts.messageId >>> 16) & 0xff;
  opts.payload.copy(buf, 10);
  const c = checksum(buf.subarray(1, 10 + n), opts.crcExtra);
  buf[10 + n] = c & 0xff;
  buf[11 + n] = (c >>> 8) & 0xff;
  return buf;
}

/**
 * Pull complete v2 frames out of one UDP datagram. PX4 does not split a frame
 * across datagrams. A bad checksum on a message we know drops one byte and
 * rescans; messages we do not decode are skipped by their length field.
 */
export function decodeDatagram(packet: Buffer): MavFrame[] {
  const out: MavFrame[] = [];
  let i = 0;
  while (i < packet.length) {
    if (packet[i] !== MAGIC) { i++; continue; }
    if (packet.length - i < 12) break;
    const len = packet[i + 1];
    const incompat = packet[i + 2];
    // Bit 0 is the signature flag. Any other incompat bit means a version we do not understand.
    if ((incompat & ~0x01) !== 0) { i++; continue; }
    const signed = (incompat & 0x01) !== 0;
    const total = 12 + len + (signed ? 13 : 0);
    if (packet.length - i < total) break;
    const messageId = packet[i + 7] | (packet[i + 8] << 8) | (packet[i + 9] << 16);
    const extra = CRC_EXTRA[messageId];
    if (extra === undefined) {
      i += total;
      continue;
    }
    const got = packet[i + 10 + len] | (packet[i + 11 + len] << 8);
    if (checksum(packet.subarray(i + 1, i + 10 + len), extra) !== got) { i++; continue; }
    out.push({
      seq: packet[i + 4],
      systemId: packet[i + 5],
      componentId: packet[i + 6],
      messageId,
      payload: Buffer.from(packet.subarray(i + 10, i + 10 + len)),
    });
    i += total;
  }
  return out;
}

function viewOf(payload: Buffer): DataView {
  return new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
}

export function heartbeatPayload(fields: {
  type: number; autopilot: number; baseMode: number; customMode: number; systemStatus: number;
}): Buffer {
  const buf = Buffer.alloc(9);
  buf.writeUInt32LE(fields.customMode >>> 0, 0);
  buf[4] = fields.type & 0xff;
  buf[5] = fields.autopilot & 0xff;
  buf[6] = fields.baseMode & 0xff;
  buf[7] = fields.systemStatus & 0xff;
  buf[8] = 3;
  return buf;
}

/** GCS heartbeat so PX4 sees a ground station on the link. Does not arm anything. */
export function gcsHeartbeatPayload(): Buffer {
  return heartbeatPayload({ type: 6, autopilot: 8, baseMode: 0, customMode: 0, systemStatus: 4 });
}

/**
 * COMMAND_LONG payload. `params` is seven floats.
 * Arming uses param1 = 1 and param2 = 0. param2 is never the PX4 force-arm value.
 */
export function commandLongPayload(command: number, targetSystem: number, targetComponent: number, params: readonly number[]): Buffer {
  if (params.length !== 7) throw new Error('COMMAND_LONG needs 7 params');
  const buf = Buffer.alloc(33);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < 7; i++) view.setFloat32(i * 4, params[i], true);
  buf.writeUInt16LE(command, 28);
  buf[30] = targetSystem & 0xff;
  buf[31] = targetComponent & 0xff;
  buf[32] = 0;
  return buf;
}

export function missionCountPayload(count: number, targetSystem: number, targetComponent: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt16LE(count, 0);
  buf[2] = targetSystem & 0xff;
  buf[3] = targetComponent & 0xff;
  return buf;
}

export function missionItemIntPayload(item: {
  seq: number;
  lat: number;
  lon: number;
  altM: number;
  targetSystem: number;
}): Buffer {
  // DataView.setInt32/setFloat32 coerce NaN to 0, which would silently plan a waypoint at 0,0 (null island).
  if (!Number.isFinite(item.lat) || Math.abs(item.lat) > 90) throw new RangeError('mission item lat must be a finite number within ±90');
  if (!Number.isFinite(item.lon) || Math.abs(item.lon) > 180) throw new RangeError('mission item lon must be a finite number within ±180');
  if (!Number.isFinite(item.altM)) throw new RangeError('mission item altM must be finite');
  const buf = Buffer.alloc(37);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setFloat32(0, 0, true); // hold time
  view.setFloat32(4, 15, true); // acceptance radius, metres
  view.setFloat32(8, 0, true);
  view.setFloat32(12, Number.NaN, true); // yaw: leave unchanged
  view.setInt32(16, Math.round(item.lat * 1e7), true);
  view.setInt32(20, Math.round(item.lon * 1e7), true);
  view.setFloat32(24, item.altM, true);
  buf.writeUInt16LE(item.seq, 28);
  buf.writeUInt16LE(CMD.NAV_WAYPOINT, 30);
  buf[32] = item.targetSystem & 0xff;
  buf[33] = AUTOPILOT_COMPONENT_ID;
  buf[34] = FRAME_GLOBAL_RELATIVE_ALT_INT;
  buf[35] = 0; // current flag is set by the autopilot when the mission starts
  buf[36] = 1;
  return buf;
}

export function missionRequestIntPayload(seq: number, targetSystem: number, targetComponent: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt16LE(seq, 0);
  buf[2] = targetSystem & 0xff;
  buf[3] = targetComponent & 0xff;
  return buf;
}

export function missionAckPayload(targetSystem: number, targetComponent: number, type: number): Buffer {
  return Buffer.from([targetSystem & 0xff, targetComponent & 0xff, type & 0xff]);
}

export function commandAckPayload(command: number, result: number): Buffer {
  const buf = Buffer.alloc(3);
  buf.writeUInt16LE(command, 0);
  buf[2] = result & 0xff;
  return buf;
}

export function readCommandLong(payload: Buffer): { command: number; params: number[]; targetSystem: number; targetComponent: number } | null {
  if (payload.length < 33) return null;
  const view = viewOf(payload);
  const params: number[] = [];
  for (let i = 0; i < 7; i++) params.push(view.getFloat32(i * 4, true));
  return { params, command: payload.readUInt16LE(28), targetSystem: payload[30], targetComponent: payload[31] };
}

export function readCommandAck(payload: Buffer): { command: number; result: number } | null {
  if (payload.length < 3) return null;
  return { command: payload.readUInt16LE(0), result: payload[2] };
}

export function readMissionCount(payload: Buffer): { count: number } | null {
  if (payload.length < 2) return null;
  return { count: payload.readUInt16LE(0) };
}

export function readMissionRequest(payload: Buffer): { seq: number } | null {
  if (payload.length < 2) return null;
  return { seq: payload.readUInt16LE(0) };
}

export function readMissionAck(payload: Buffer): { type: number } | null {
  if (payload.length < 3) return null;
  return { type: payload[2] };
}

export function readMissionItemInt(payload: Buffer): { seq: number; command: number; lat: number; lon: number; altM: number } | null {
  if (payload.length < 37) return null;
  const view = viewOf(payload);
  return {
    lat: view.getInt32(16, true) / 1e7,
    lon: view.getInt32(20, true) / 1e7,
    altM: view.getFloat32(24, true),
    seq: payload.readUInt16LE(28),
    command: payload.readUInt16LE(30),
  };
}

/** Relative altitude in metres, from GLOBAL_POSITION_INT. Null if the frame is short. */
export function readGlobalPosition(payload: Buffer): { lat: number; lon: number; relativeAltM: number } | null {
  if (payload.length < 28) return null;
  const view = viewOf(payload);
  return {
    lat: view.getInt32(4, true) / 1e7,
    lon: view.getInt32(8, true) / 1e7,
    relativeAltM: view.getInt32(16, true) / 1000,
  };
}

/**
 * SYS_STATUS battery_remaining at the dialect offset (the int8 after the base
 * uint16 sensor/error fields). -1 means the autopilot did not send a percentage.
 */
export function readBatteryRemaining(payload: Buffer): number | null {
  if (payload.length < 31) return null;
  return payload.readInt8(30);
}

export function globalPositionPayload(lat: number, lon: number, relativeAltM: number): Buffer {
  const buf = Buffer.alloc(28);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const mm = Math.round(relativeAltM * 1000);
  view.setUint32(0, 0, true);
  view.setInt32(4, Math.round(lat * 1e7), true);
  view.setInt32(8, Math.round(lon * 1e7), true);
  view.setInt32(12, mm, true);
  view.setInt32(16, mm, true);
  view.setInt16(20, 0, true);
  view.setInt16(22, 0, true);
  view.setInt16(24, 0, true);
  view.setUint16(26, 0xffff, true);
  return buf;
}

/** Base SYS_STATUS length; battery_remaining sits at the dialect offset. */
export function sysStatusPayload(batteryRemaining: number): Buffer {
  const buf = Buffer.alloc(31);
  buf.writeInt8(batteryRemaining, 30);
  return buf;
}
