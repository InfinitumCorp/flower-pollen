import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { openDb, run, tx, type DB } from "../src/db.ts";
import { buildApp } from "../src/app.ts";
import { createApiKey } from "../src/auth.ts";
import { OntologyRegistry } from "../src/ontology.ts";

let app: FastifyInstance;
let db: DB;
const registry = new OntologyRegistry(":memory:");
const keys: Record<string, string> = {};

before(async () => {
  db = openDb(":memory:");
  app = buildApp(db, { odin: {}, authThrottle: false, ontology: registry });
  tx(db, () => {
    for (const role of ["commander", "operator", "auditor", "agent"]) {
      keys[role] = createApiKey(db, "test", `key-${role}`, role as "commander").key;
    }
  });
  const t = "2026-12-20T10:00:00.000Z";
  run(db, `INSERT INTO alerts (kind, severity, aircraft_id, mission_id, station_id, detail, created_at)
           VALUES (?,?,?,?,?,?,?)`, "low_battery", "critical", null, null, null, "x", t);
  await app.ready();
});
after(() => app.close());

const call = (method: "GET" | "POST", url: string, role: string, payload?: unknown) => app.inject({
  method, url,
  headers: { "x-api-key": keys[role], ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
  ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
});

test("ontology audit API: pagination, action filter, validation and tamper detection", async () => {
  const ack = { acknowledgedBy: "operator:sam", acknowledgedAt: "2026-12-20T11:00:00.000Z" };
  await call("POST", "/v1/ontology/actions/AcknowledgeAlert/execute", "auditor", { targetId: "1", params: ack, dryRun: true });
  await call("POST", "/v1/ontology/actions/AcknowledgeAlert/execute", "operator", { targetId: "1", params: ack });
  await call("POST", "/v1/ontology/actions/AcknowledgeAlert/execute", "operator", { targetId: "1", params: ack });

  const all = (await call("GET", "/v1/ontology/audit", "auditor")).json();
  assert.equal(all.length, 3);
  const page = (await call("GET", `/v1/ontology/audit?afterSeq=${all[0].seq}&limit=1`, "auditor")).json();
  assert.equal(page.length, 1);
  assert.equal(page[0].seq, all[1].seq);
  assert.equal(page[0].prevHash, all[0].hash);
  assert.equal((await call("GET", "/v1/ontology/audit?action=NoSuchAction", "auditor")).json().length, 0);
  assert.equal((await call("GET", "/v1/ontology/audit?action=AcknowledgeAlert", "auditor")).json().length, 3);
  assert.equal((await call("GET", "/v1/ontology/audit?limit=0", "auditor")).statusCode, 400);
  assert.equal((await call("GET", "/v1/ontology/audit?afterSeq=-1", "auditor")).statusCode, 400);

  assert.equal((await call("GET", "/v1/ontology/audit/verify", "auditor")).json().ok, true);
  const raw = (registry as any).db;
  assert.throws(() => raw.prepare("UPDATE ontology_action_audit SET status = 'applied' WHERE id = ?").run(all[0].seq), /append-only/);
  assert.throws(() => raw.prepare("DELETE FROM ontology_action_audit WHERE id = ?").run(all[0].seq), /append-only/);
  assert.equal((await call("GET", "/v1/ontology/audit", "auditor")).json().length, 3);
});
