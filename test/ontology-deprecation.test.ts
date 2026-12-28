import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry } from "../src/ontology.ts";
import type { ObjectType } from "../src/ontology.ts";

const mk = (name: string, deprecated = false): ObjectType => ({
  name,
  primaryKey: "id",
  properties: { id: { name: "id", type: "string", required: true } },
  schemaVersion: 1,
  metadata: {},
  deprecation: deprecated ? { deprecated, message: "retired" } : { deprecated: false },
});

test("deprecated object types refuse new writes and new links", () => {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType(mk("A"));
  r.registerObjectType(mk("B"));
  r.registerLinkType({ name: "rel", sourceType: "A", targetType: "B", cardinality: "many-to-many" });
  r.upsertObject("A", { id: "a1" });
  r.upsertObject("B", { id: "b1" });
  r.registerObjectType({ ...mk("B", true), schemaVersion: 2 });
  assert.throws(() => r.upsertObject("B", { id: "b2" }), /deprecated/);
  assert.throws(() => r.linkObjects("rel", "a1", "b1"), /deprecated/);
});

test("deprecated object types stay readable, searchable and unlinkable", () => {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType(mk("A"));
  r.registerObjectType(mk("B"));
  r.registerLinkType({ name: "rel", sourceType: "A", targetType: "B", cardinality: "many-to-many" });
  r.upsertObject("A", { id: "a1" });
  r.upsertObject("B", { id: "b1" });
  r.linkObjects("rel", "a1", "b1");
  r.registerObjectType({ ...mk("B", true), schemaVersion: 2 });
  assert.deepStrictEqual(r.getObject("B", "b1")?.id, "b1");
  assert.deepStrictEqual(r.listObjectIds("B"), ["b1"]);
  assert.ok(r.getNeighbors("A", "a1", { link: "rel" }).length === 1);
  assert.strictEqual(r.unlinkObjects("rel", "a1", "b1"), true);
  assert.deepStrictEqual(r.listLinkInstances("rel"), []);
});
