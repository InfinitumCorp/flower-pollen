import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

function reg() {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType({
    name: "Node", primaryKey: "id",
    properties: { id: { name: "id", type: "string", required: true } },
    schemaVersion: 1, metadata: {}, deprecation: { deprecated: false },
  });
  r.registerLinkType({ name: "next", sourceType: "Node", targetType: "Node", cardinality: "many-to-many" });
  for (const id of ["a", "b"]) r.upsertObject("Node", { id });
  r.linkObjects("next", "a", "b");
  return r;
}

test("getNeighbors and traverse reject an invalid direction instead of defaulting to both", () => {
  const r = reg();
  assert.throws(() => r.getNeighbors("Node", "a", { direction: "sideways" as any }), OntologyValidationError);
  assert.throws(() => r.traverse("Node", "a", { direction: "sideways" as any }), OntologyValidationError);
  assert.strictEqual(r.getNeighbors("Node", "a", { direction: "out" }).length, 1);
  assert.strictEqual(r.getNeighbors("Node", "a", { direction: "in" }).length, 0);
});
