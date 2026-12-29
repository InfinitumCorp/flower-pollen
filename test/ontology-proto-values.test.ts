import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("__proto__/constructor keys and non-finite numbers are rejected without polluting prototypes", () => {
  const o: any = new OntologyRegistry();
  o.registerObjectType({ name: "t", primaryKey: "id", schemaVersion: 1, properties: { id: { name: "id", type: "string" }, n: { name: "n", type: "number" } } });
  const bad = [
    JSON.parse('{"id":"a","__proto__":{"x":1}}'),
    JSON.parse('{"id":"a","constructor":1}'),
    { id: "a", n: NaN },
    { id: "a", n: Infinity },
    { id: "" },
  ];
  for (const v of bad) assert.throws(() => o.upsertObject("t", v), OntologyValidationError);
  assert.equal(({} as any).x, undefined);
  assert.deepEqual(o.listObjectIds("t"), []);
  o.close();
});
