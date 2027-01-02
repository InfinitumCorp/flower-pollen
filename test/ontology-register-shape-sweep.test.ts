import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("register*/addLineageEdge reject malformed shapes with OntologyValidationError only", () => {
  const r: any = new OntologyRegistry();
  r.registerObjectType({ name: "S", primaryKey: "id", properties: { id: { name: "id", type: "string", required: true }, n: { name: "n", type: "number" } }, schemaVersion: 1, metadata: {}, deprecation: { deprecated: false } });
  const bads: any[] = [null, 5, "x", [], {}, { name: "m" }, { name: "m", objectType: "S", aggregation: {} }, { name: "m", objectType: "S", aggregation: null },
    { name: "m", objectType: "S", aggregation: "sum", property: {} }, { name: "m", objectType: "S", filters: "x" },
    { name: "m", objectType: "S", aggregation: "count", filters: [null] }, { name: "m", objectType: "S", aggregation: "count", filters: [{ property: "n", op: "eq", value: {} }] }];
  for (const fn of ["registerMetric", "registerLinkType", "registerActionType", "addLineageEdge"]) {
    for (const b of bads) {
      try { r[fn](b); } catch (e: any) {
        assert.ok(e instanceof OntologyValidationError, `${fn}(${JSON.stringify(b)}) threw raw: ${e?.message}`);
      }
    }
  }
  r.close();
});
