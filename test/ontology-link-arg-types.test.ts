import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("linkObjects/unlinkObjects reject non-string endpoints with validation errors", () => {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType({ name: "N", primaryKey: "id", properties: { id: { name: "id", type: "string", required: true } }, schemaVersion: 1, metadata: {}, deprecation: { deprecated: false } });
  r.registerLinkType({ name: "N_N", sourceType: "N", targetType: "N", cardinality: "many-to-many", directed: true, metadata: {} } as any);
  r.upsertObject("N", { id: "a" });
  for (const bad of [null, undefined, 1, {}, ["a"]]) {
    assert.throws(() => r.linkObjects("N_N", bad as any, "a"), OntologyValidationError);
    assert.throws(() => r.linkObjects("N_N", "a", bad as any), OntologyValidationError);
    assert.strictEqual(r.unlinkObjects("N_N", bad as any, "a"), false);
  }
  assert.throws(() => r.linkObjects(null as any, "a", "a"), OntologyValidationError);
});
