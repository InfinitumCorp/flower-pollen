/**
 * Minimal unindexed MCAP log of one JSON message.
 *
 * Record opcodes, the 8-byte magic, and the header/schema/channel/message/footer
 * layouts are taken from anduril/mcap-rs (Apache-2.0), which follows the
 * Foxglove MCAP specification:
 *   src/lib.rs MAGIC, src/records.rs op::* and Header/SchemaHeader/Channel/MessageHeader/Footer
 *   commit b4b7de7c18bbaf3e9df3c2a4fdc2aff3a9789734
 *
 * Copyright © 2022 Anduril Industries. Licensed under the Apache License, Version 2.0.
 * This writer does not compress, index, or call any network. It is a local log.
 */

export const MCAP_MAGIC = Buffer.from([0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a]);

export const MCAP_OP = {
  HEADER: 0x01,
  FOOTER: 0x02,
  SCHEMA: 0x03,
  CHANNEL: 0x04,
  MESSAGE: 0x05,
} as const;

const stringLE = (s: string) => {
  const body = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length, 0);
  return Buffer.concat([len, body]);
};

const record = (opcode: number, data: Buffer) => {
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(data.length), 0);
  return Buffer.concat([Buffer.from([opcode]), len, data]);
};

export interface McapMessage {
  topic: string;
  json: string;
  logTimeNs: bigint;
}

/** One JSON channel, no summary section. Footer summary offsets are zero. */
export function writeMcap(message: McapMessage): Buffer {
  const header = record(MCAP_OP.HEADER, Buffer.concat([stringLE(''), stringLE('flower-pollen')]));
  const schemaBody = Buffer.from('{"type":"object"}', 'utf8');
  const schemaLen = Buffer.alloc(4);
  schemaLen.writeUInt32LE(schemaBody.length, 0);
  const schema = record(MCAP_OP.SCHEMA, Buffer.concat([
    u16(1), stringLE('pollen.FeedBundle'), stringLE('jsonschema'), schemaLen, schemaBody,
  ]));
  const channel = record(MCAP_OP.CHANNEL, Buffer.concat([
    u16(1), u16(1), stringLE(message.topic), stringLE('json'), u32(0),
  ]));
  const payload = Buffer.from(message.json, 'utf8');
  const msg = record(MCAP_OP.MESSAGE, Buffer.concat([
    u16(1), u32(0), u64(message.logTimeNs), u64(message.logTimeNs), payload,
  ]));
  const footerBody = Buffer.alloc(8 + 8 + 4);
  const footer = record(MCAP_OP.FOOTER, footerBody);
  return Buffer.concat([MCAP_MAGIC, header, schema, channel, msg, footer, MCAP_MAGIC]);
}

export interface McapRecord { opcode: number; data: Buffer }

/** Walk records between the leading and trailing magic. Throws if the magic is wrong. */
export function readMcapRecords(file: Buffer): McapRecord[] {
  // Leading and trailing magic must be distinct, so a shorter file (e.g. a lone 8-byte magic) is truncated.
  if (file.length < 16) throw new RangeError('MCAP file too short');
  if (!file.subarray(0, 8).equals(MCAP_MAGIC) || !file.subarray(file.length - 8).equals(MCAP_MAGIC)) {
    throw new RangeError('MCAP magic missing');
  }
  const records: McapRecord[] = [];
  let i = 8;
  const end = file.length - 8;
  while (i + 9 <= end) {
    const opcode = file[i];
    const len = Number(file.readBigUInt64LE(i + 1));
    const start = i + 9;
    if (start + len > end) throw new RangeError('MCAP record overruns the file');
    records.push({ opcode, data: file.subarray(start, start + len) });
    i = start + len;
  }
  if (i !== end) throw new RangeError('MCAP trailing bytes');
  return records;
}

const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n, 0);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
};
const u64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n, 0);
  return b;
};
