import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry, OntologyValidationError, MAX_INSTANCE_ID_LENGTH, MAX_INSTANCE_BYTES } from "../src/ontology.ts";

function reg() {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType({
    name: "Blob", primaryKey: "id",
    properties: { id: { name: "id", type: "string", required: true }, note: { name: "note", type: "string", required: false } },
    schemaVersion: 1, metadata: {}, deprecation: { deprecated: false },
  });
  return r;
}

test("upsertObject rejects oversized ids and payloads, accepts boundary", () => {
  const r = reg();
  assert.throws(() => r.upsertObject("Blob", { id: "x".repeat(MAX_INSTANCE_ID_LENGTH + 1) }), OntologyValidationError);
  assert.throws(() => r.upsertObject("Blob", { id: "a", note: "y".repeat(MAX_INSTANCE_BYTES) }), OntologyValidationError);
  assert.strictEqual(r.upsertObject("Blob", { id: "x".repeat(MAX_INSTANCE_ID_LENGTH) }).length, MAX_INSTANCE_ID_LENGTH);
  assert.strictEqual(r.getObject("Blob", "a"), undefined);
});
