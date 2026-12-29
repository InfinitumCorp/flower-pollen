import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";
import { seedOntology, ACTIONS } from "../src/ontology-seed.ts";

test("executeAction rejects null/non-object requests with OntologyValidationError", () => {
  const o: any = new OntologyRegistry();
  seedOntology(o);
  const name = ACTIONS[0].name;
  for (const bad of [null, undefined, [], 42, "x"]) {
    assert.throws(() => o.executeAction(name, bad), OntologyValidationError);
  }
  assert.equal(o.verifyActionAudit().ok, true);
  o.close();
});
