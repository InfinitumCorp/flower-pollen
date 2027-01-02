import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("searchObjects rejects malformed orderBy with a clear message", () => {
  const r: any = new OntologyRegistry();
  r.registerObjectType({ name: "S", primaryKey: "id", properties: { id: { name: "id", type: "string", required: true } }, schemaVersion: 1, metadata: {}, deprecation: { deprecated: false } });
  for (const bad of [null, "x", 5, [], {}, { property: 3 }]) {
    assert.throws(() => r.searchObjects("S", { orderBy: bad }), (e: any) => e instanceof OntologyValidationError && /orderBy must be an object/.test(JSON.stringify([e.message, e.problems])));
  }
  assert.deepEqual(r.searchObjects("S", { orderBy: { property: "id" } }).objects, []);
  r.close();
});
