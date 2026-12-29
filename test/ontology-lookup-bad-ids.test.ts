import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

function make(): any {
  const r: any = new OntologyRegistry();
  r.registerObjectType({ name: "S", primaryKey: "id", properties: { id: { name: "id", type: "string", required: true } }, schemaVersion: 1, metadata: {}, deprecation: { deprecated: false } });
  r.upsertObject("S", { id: "a" });
  return r;
}

test("getObject/deleteObject with non-string ids are inert misses, never crash or remove data", () => {
  const r = make();
  for (const bad of [null, undefined, 5, {}, []]) {
    assert.equal(r.getObject("S", bad), undefined);
    assert.equal(r.deleteObject("S", bad), false);
  }
  assert.deepEqual(r.getObject("S", "a"), { id: "a" });
  r.close();
});

test("upsertObject and listObjectIds reject malformed arguments", () => {
  const r = make();
  for (const bad of [null, undefined, 5, "x"]) {
    assert.throws(() => r.upsertObject("S", bad), OntologyValidationError);
  }
  for (const bad of [null, undefined, 5]) {
    assert.throws(() => r.listObjectIds(bad), OntologyValidationError);
  }
  assert.deepEqual(r.listObjectIds("S"), ["a"]);
  r.close();
});
