import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

function make(): any {
  const r: any = new OntologyRegistry();
  r.registerObjectType({ name: "Station", primaryKey: "id", properties: { id: { name: "id", type: "string", required: true } }, schemaVersion: 1, metadata: {}, deprecation: { deprecated: false } });
  r.registerLinkType({ name: "twin", sourceType: "Station", targetType: "Station", cardinality: "many-to-many" });
  return r;
}

test("deleteObject/unlinkObjects return false for non-string ids, no SQLite TypeError", () => {
  const r = make();
  for (const bad of [undefined, null, 5, {}]) {
    assert.equal(r.deleteObject("Station", bad), false);
    assert.equal(r.unlinkObjects("twin", bad, "a"), false);
    assert.equal(r.unlinkObjects("twin", "a", bad), false);
  }
  r.close();
});

test("getNeighbors returns [] for non-string ids and rejects non-string link filter", () => {
  const r = make();
  for (const bad of [undefined, null, 5, {}]) {
    assert.deepEqual(r.getNeighbors("Station", bad), []);
    assert.deepEqual(r.getNeighbors(bad, "a"), []);
  }
  assert.throws(() => r.getNeighbors("Station", "a", { link: 5 }), OntologyValidationError);
  r.close();
});
