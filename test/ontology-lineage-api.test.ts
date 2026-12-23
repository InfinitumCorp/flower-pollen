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
  tx(db, () => { key = createApiKey(db, "test", "key-auditor", "auditor").key; });
  await app.ready();
});
after(() => app.close());

const get = (url: string, k: string | null = key) =>
  app.inject({ method: "GET", url, headers: k ? { "x-api-key": k } : {} });

test("lineage routes reject unauthenticated callers", async () => {
  for (const p of ["/v1/ontology/lineage", "/v1/ontology/lineage/impact?node=x", "/v1/ontology/lineage/upstream?node=x"]) {
    const res = await get(p, null);
    assert.ok(res.statusCode === 401 || res.statusCode === 403, `${p} -> ${res.statusCode}`);
  }
});

test("lineage impact/upstream validate query parameters", async () => {
  assert.equal((await get("/v1/ontology/lineage/impact")).statusCode, 400);
  assert.equal((await get("/v1/ontology/lineage/impact?node=x&maxDepth=0")).statusCode, 400);
  assert.equal((await get("/v1/ontology/lineage/upstream?node=x&maxDepth=51")).statusCode, 400);
  assert.equal((await get("/v1/ontology/lineage/upstream?node=x&maxDepth=abc")).statusCode, 400);
  assert.equal((await get("/v1/ontology/lineage?includeDerived=maybe")).statusCode, 400);
});

test("lineage listing returns seeded edges for readers", async () => {
  const res = await get("/v1/ontology/lineage");
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.ok(Array.isArray(body) ? body.length > 0 : Object.keys(body).length > 0);
});
