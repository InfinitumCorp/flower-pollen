import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("searchObjects rejects null/non-object options with OntologyValidationError", () => {
  const r: any = new OntologyRegistry();
  r.registerObjectType({ name: "S", primaryKey: "id", properties: { id: { name: "id", type: "string", required: true } }, schemaVersion: 1, metadata: {}, deprecation: { deprecated: false } });
  for (const bad of [null, 5, "x", []]) assert.throws(() => r.searchObjects("S", bad), OntologyValidationError);
  r.close();
});
