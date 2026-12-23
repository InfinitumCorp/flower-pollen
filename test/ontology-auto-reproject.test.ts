import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { openDb, tx, type DB } from "../src/db.ts";
import { buildApp } from "../src/app.ts";
import { createApiKey } from "../src/auth.ts";
import { OntologyRegistry } from "../src/ontology.ts";

let app: FastifyInstance;
let db: DB;
let key = "";

before(async () => {
  db = openDb(":memory:");
  app = buildApp(db, { odin: {}, authThrottle: false, ontology: new OntologyRegistry(":memory:") });
  tx(db, () => { key = createApiKey(db, "test", "key-cmd", "commander").key; });
  await app.ready();
});
after(() => app.close());

test("a product write is visible to the next ontology read without a manual projection", async () => {
  const headers = { "x-api-key": key };
  const created = await app.inject({
    method: "POST", url: "/v1/stations", headers,
    payload: { callsign: "AUTO-1", kind: "fixed", lat: 10, lon: 20, bayCount: 2 },
  });
  assert.equal(created.statusCode, 201);
  const id = (created.json() as { id: string }).id;
  const obj = await app.inject({ method: "GET", url: `/v1/ontology/objects/Station/${id}`, headers });
  assert.equal(obj.statusCode, 200);
});
