import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("searchObjects handles huge offsets without raw SQLite errors", () => {
  const r: any = new OntologyRegistry();
  r.registerObjectType({ name: "S", primaryKey: "id", properties: { id: { name: "id", type: "string", required: true } }, schemaVersion: 1, metadata: {}, deprecation: { deprecated: false } });
  for (const off of [Number.MAX_SAFE_INTEGER, 1e300, 2 ** 63]) {
    try {
      const out = r.searchObjects("S", { offset: off });
      assert.deepEqual(out.objects, []);
    } catch (e) {
      assert.ok(e instanceof OntologyValidationError, String(e));
    }
  }
  r.close();
});
