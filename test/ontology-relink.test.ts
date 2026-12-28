import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";
import type { ObjectType } from "../src/ontology.ts";

const mk = (name: string): ObjectType => ({
  name,
  primaryKey: "id",
  properties: { id: { name: "id", type: "string", required: true } },
  schemaVersion: 1,
  metadata: {},
  deprecation: { deprecated: false },
});

test("unlink frees a one-to-one slot and relink succeeds; duplicate link is a no-op", () => {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType(mk("A"));
  r.registerObjectType(mk("B"));
  r.registerLinkType({ name: "pair", sourceType: "A", targetType: "B", cardinality: "one-to-one" });
  for (const id of ["a1", "a2"]) r.upsertObject("A", { id });
  for (const id of ["b1", "b2"]) r.upsertObject("B", { id });
  r.linkObjects("pair", "a1", "b1");
  r.linkObjects("pair", "a1", "b1");
  assert.strictEqual(r.listLinkInstances("pair").length, 1);
  assert.throws(() => r.linkObjects("pair", "a1", "b2"), OntologyValidationError);
  assert.throws(() => r.linkObjects("pair", "a2", "b1"), OntologyValidationError);
  assert.strictEqual(r.unlinkObjects("pair", "a1", "b1"), true);
  assert.strictEqual(r.unlinkObjects("pair", "a1", "b1"), false);
  r.linkObjects("pair", "a1", "b2");
  r.linkObjects("pair", "a2", "b1");
  assert.strictEqual(r.listLinkInstances("pair").length, 2);
});
