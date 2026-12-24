import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { openDb, run, tx, type DB } from "../src/db.ts";
import { buildApp } from "../src/app.ts";
import { createApiKey } from "../src/auth.ts";
import { OntologyRegistry } from "../src/ontology.ts";

let app: FastifyInstance;
let db: DB;
const keys: Record<string, string> = {};

before(async () => {
  db = openDb(":memory:");
  app = buildApp(db, { odin: {}, authThrottle: false, ontology: new OntologyRegistry(":memory:") });
  tx(db, () => {
    for (const role of ["commander", "auditor"]) keys[role] = createApiKey(db, "test", `key-${role}`, role as "commander").key;
  });
  await app.ready();
});
after(() => app.close());

const h = (role: string) => ({ "x-api-key": keys[role] });

test("POST /v1/ontology/project picks up new product rows and is role-gated", async () => {
  run(db, `INSERT INTO alerts (kind, severity, aircraft_id, mission_id, station_id, detail, created_at)
           VALUES (?,?,?,?,?,?,?)`, "low_battery", "warning", null, null, null, "x", "2026-12-23T10:00:00.000Z");
  assert.equal((await app.inject({ method: "POST", url: "/v1/ontology/project", headers: h("auditor") })).statusCode, 403);
  const res = await app.inject({ method: "POST", url: "/v1/ontology/project", headers: h("commander") });
  assert.equal(res.statusCode, 200);
  const obj = await app.inject({ method: "GET", url: "/v1/ontology/objects/Alert/1", headers: h("auditor") });
  assert.equal(obj.statusCode, 200);
});

test("POST /v1/ontology/project is idempotent: repeated runs yield identical results", async () => {
  const a = await app.inject({ method: "POST", url: "/v1/ontology/project", headers: h("commander") });
  const b = await app.inject({ method: "POST", url: "/v1/ontology/project", headers: h("commander") });
  assert.equal(a.statusCode, 200);
  assert.equal(b.statusCode, 200);
  assert.deepEqual(b.json(), a.json());
});
