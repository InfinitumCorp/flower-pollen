import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("listLineage and listActionAudit reject non-object options with a validation error", () => {
  const r = new OntologyRegistry(":memory:");
  for (const bad of [null, 5, "x", []]) {
    assert.throws(() => r.listLineage(bad as any), OntologyValidationError);
    assert.throws(() => r.listActionAudit(bad as any), OntologyValidationError);
  }
  assert.deepStrictEqual(r.listActionAudit(), []);
  assert.deepStrictEqual(r.listLineage(), []);
});
