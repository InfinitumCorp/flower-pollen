import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";
import { seedOntology } from "../src/ontology-seed.ts";

test("listActionAudit rejects non-string action filter with OntologyValidationError", () => {
  const o: any = new OntologyRegistry();
  seedOntology(o);
  for (const bad of [{}, [], 5, true]) {
    assert.throws(() => o.listActionAudit({ action: bad }), OntologyValidationError);
  }
  assert.deepEqual(o.listActionAudit({ action: undefined }), o.listActionAudit({}));
  assert.deepEqual(o.listActionAudit({ action: "no-such-action" }), []);
  o.close();
});
