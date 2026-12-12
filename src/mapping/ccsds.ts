/**
 * CCSDS Space Packet primary header (6 octets, network byte order).
 *
 * Field masks and the length rule (packet length word = total octets − 7)
 * are ported from nasa/cFE `modules/msg/fsw/inc/ccsds_hdr.h` and
 * `modules/msg/fsw/src/cfe_msg_ccsdspri.c` (Apache-2.0, commit
 * a80ef81915c076bf3f820f06ec860723adb6cd3f). This is a telemetry framing
 * helper. It does not carry a command and it does not approve anything.
 *
 * Copyright (c) 2023 United States Government as represented by the
 * Administrator of the National Aeronautics and Space Administration.
 * Ported under the Apache License, Version 2.0.
 */

const VERSION_SHIFT = 13;
const TYPE_MASK = 0x1000;
const SECONDARY_MASK = 0x0800;
const APID_MASK = 0x07ff;
const SEG_SHIFT = 14;
const SEQ_MASK = 0x3fff;
/** Unsegmented / complete packet, cFE `CFE_MSG_SEGFLG_UNSEG`. */
export const SEG_UNSEGMENTED = 0x3;
/** cFE `CFE_MSG_SIZE_OFFSET`: length word counts octets after itself, minus one. */
export const LENGTH_OFFSET = 7;

export interface SpacePacketFields {
  version: number;
  /** Telemetry when false, command when true. Map packets are always telemetry. */
  command: boolean;
  secondaryHeader: boolean;
  apid: number;
  sequenceFlags: number;
  sequenceCount: number;
  payload: Buffer;
}

export function encodeSpacePacket(fields: SpacePacketFields): Buffer {
  if (fields.version < 0 || fields.version > 7) throw new RangeError('CCSDS version is 3 bits');
  if (fields.apid < 0 || fields.apid > APID_MASK) throw new RangeError('APID is 11 bits');
  if (fields.sequenceFlags < 0 || fields.sequenceFlags > 3) throw new RangeError('sequence flags are 2 bits');
  if (fields.sequenceCount < 0 || fields.sequenceCount > SEQ_MASK) throw new RangeError('sequence count is 14 bits');
  if (fields.payload.length < 1 || fields.payload.length > 65536) throw new RangeError('payload length');
  const stream =
    (fields.version << VERSION_SHIFT) |
    (fields.command ? TYPE_MASK : 0) |
    (fields.secondaryHeader ? SECONDARY_MASK : 0) |
    (fields.apid & APID_MASK);
  const sequence = ((fields.sequenceFlags & 3) << SEG_SHIFT) | (fields.sequenceCount & SEQ_MASK);
  const lengthWord = fields.payload.length + 6 - LENGTH_OFFSET;
  const buf = Buffer.alloc(6 + fields.payload.length);
  buf.writeUInt16BE(stream, 0);
  buf.writeUInt16BE(sequence, 2);
  buf.writeUInt16BE(lengthWord, 4);
  fields.payload.copy(buf, 6);
  return buf;
}

export function decodeSpacePacket(buf: Buffer): SpacePacketFields {
  if (buf.length < 7) throw new RangeError('packet shorter than a primary header plus one octet');
  const stream = buf.readUInt16BE(0);
  const sequence = buf.readUInt16BE(2);
  const lengthWord = buf.readUInt16BE(4);
  const total = lengthWord + LENGTH_OFFSET;
  if (total !== buf.length) throw new RangeError(`length word ${lengthWord} does not match ${buf.length} octets`);
  return {
    version: (stream >> VERSION_SHIFT) & 7,
    command: (stream & TYPE_MASK) !== 0,
    secondaryHeader: (stream & SECONDARY_MASK) !== 0,
    apid: stream & APID_MASK,
    sequenceFlags: (sequence >> SEG_SHIFT) & 3,
    sequenceCount: sequence & SEQ_MASK,
    payload: Buffer.from(buf.subarray(6)),
  };
}

/** POLLEN map telemetry APID. Not a command APID. */
export const POLLEN_MAP_APID = 0x080;
