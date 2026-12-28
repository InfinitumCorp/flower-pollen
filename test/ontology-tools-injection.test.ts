import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { openDb, tx, type DB } from "../src/db.ts";
import { buildApp } from "../src/app.ts";
import { createApiKey } from "../src/auth.ts";
import { OntologyRegistry } from "../src/ontology.ts";

let app: FastifyInstance;
let db: DB;
let agentKey = "";

before(async () => {
  db = openDb(":memory:");
  app = buildApp(db, { odin: {}, authThrottle: false, ontology: new OntologyRegistry(":memory:") });
  tx(db, () => { agentKey = createApiKey(db, "test", "key-agent", "agent" as "commander").key; });
  await app.ready();
});
after(() => app.close());

const call = (name: string, args: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/v1/ontology/tools/call", headers: { "x-api-key": agentKey }, payload: { name, arguments: args } });

test("tools/call path arguments are URL-encoded and cannot escape into other routes", async () => {
  for (const evil of ["../audit/verify", "Aircraft/../../audit/verify", "Aircraft?x=1", "%2e%2e/audit/verify"]) {
    const res = await call("ontology_get_object", { type: evil, id: "a1" });
    assert.ok(res.statusCode >= 400 && res.statusCode < 500, `${evil} -> ${res.statusCode}`);
    assert.notEqual(res.json().ok, true);
  }
});

test("tools/call rejects non-scalar arguments on GET tools instead of sending [object Object]", async () => {
  const res = await call("ontology_get_object", { type: "Aircraft", id: "a1", extra: { a: 1 } });
  assert.equal(res.statusCode, 400);
  const arr = await call("ontology_get_object", { type: "Aircraft", id: "a1", extra: [1, 2] });
  assert.equal(arr.statusCode, 400);
});
