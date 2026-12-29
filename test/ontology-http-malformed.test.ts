import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, tx } from "../src/db.ts";
import { buildApp } from "../src/app.ts";
import { createApiKey } from "../src/auth.ts";

test("malformed ontology HTTP inputs never yield a 5xx", async () => {
  const db = openDb(":memory:");
  const app = buildApp(db, { odin: {}, authThrottle: false });
  let key = "";
  tx(db, () => { key = createApiKey(db, "test", "k", "commander").key; });
  const headers = { "x-api-key": key, "content-type": "application/json" };
  const cases: [string, string, string | undefined][] = [
    ["POST", "/v1/ontology/objects/Station/search", "[]"],
    ["POST", "/v1/ontology/objects/Station/search", '{"where":"x"}'],
    ["POST", "/v1/ontology/metrics/x/query", "null"],
    ["POST", "/v1/ontology/metrics/x/query", "5"],
    ["GET", "/v1/ontology/path?from=a&to=b", undefined],
    ["GET", "/v1/ontology/path?from=a:b&to=c:d&maxDepth=x", undefined],
    ["GET", "/v1/ontology/objects/Station/s1/traverse?depth=abc&links=,,", undefined],
    ["GET", "/v1/ontology/objects/Station/s1/neighbors?direction=zz", undefined],
    ["GET", "/v1/ontology/lineage/impact?node=", undefined],
    ["GET", "/v1/ontology/audit?afterSeq=abc&limit=-1", undefined],
    ["POST", "/v1/ontology/tools/call", "null"],
    ["POST", "/v1/ontology/tools/call", '{"name":"x","arguments":5}'],
    ["POST", "/v1/ontology/tools/call", '{"name":5}'],
    ["POST", "/v1/ontology/actions/x/execute", "null"],
    ["POST", "/v1/ontology/actions/x/execute", "[1]"],
  ];
  try {
    for (const [method, url, payload] of cases) {
      const r = await app.inject({ method: method as "GET" | "POST", url, headers, payload });
      assert.ok(r.statusCode >= 400 && r.statusCode < 500, `${method} ${url} ${payload ?? ""} -> ${r.statusCode}`);
    }
  } finally { await app.close(); }
});
