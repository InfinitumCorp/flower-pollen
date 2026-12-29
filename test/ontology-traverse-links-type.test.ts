import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";
import { seedOntology } from "../src/ontology-seed.ts";

test("traverse rejects non-array links option with OntologyValidationError", () => {
  const o: any = new OntologyRegistry();
  seedOntology(o);
  o.upsertObject("Station", { id: "s1", callsign: "c", kind: "fixed", lat: 1, lon: 1, bayCount: 1, status: "online", createdAt: "2026-01-01T00:00:00Z" });
  for (const bad of [{}, 5, true, -1, "Station"]) {
    assert.throws(() => o.traverse("Station", "s1", { links: bad }), OntologyValidationError);
  }
  assert.deepEqual(o.traverse("Station", "s1", { links: [] }), []);
  o.close();
});
