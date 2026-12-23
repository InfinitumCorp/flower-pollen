import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { openDb, tx, type DB } from "../src/db.ts";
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
    for (const role of ["commander", "operator", "auditor", "agent"]) {
      keys[role] = createApiKey(db, "test", `key-${role}`, role as "commander").key;
    }
  });
  await app.ready();
});
after(() => app.close());

const get = (url: string, role?: string) =>
  app.inject({ method: "GET", url, headers: role ? { "x-api-key": keys[role] } : {} });

test("ontology audit RBAC: verify limited to commander/auditor, listing excludes operator, anonymous rejected", async () => {
  assert.equal((await get("/v1/ontology/audit/verify", "commander")).json().ok, true);
  assert.equal((await get("/v1/ontology/audit/verify", "auditor")).json().ok, true);
  assert.equal((await get("/v1/ontology/audit/verify", "operator")).statusCode, 403);
  assert.equal((await get("/v1/ontology/audit/verify", "agent")).statusCode, 403);
  assert.equal((await get("/v1/ontology/audit", "agent")).statusCode, 200);
  assert.equal((await get("/v1/ontology/audit", "operator")).statusCode, 403);
  assert.equal((await get("/v1/ontology/audit")).statusCode, 401);
});
