import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry } from "../src/ontology.ts";

const type = (name: string) => ({
  name, primaryKey: "id",
  properties: { id: { name: "id", type: "string" as const, required: true } },
  schemaVersion: 1, metadata: {}, deprecation: { deprecated: false },
});

test("deleteObject removes only links touching that typed instance, not same-id objects of another type", () => {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType(type("A"));
  r.registerObjectType(type("B"));
  r.registerLinkType({ name: "a_to_b", sourceType: "A", targetType: "B", cardinality: "many-to-many" });
  r.upsertObject("A", { id: "1" });
  r.upsertObject("A", { id: "2" });
  r.upsertObject("B", { id: "1" });
  r.linkObjects("a_to_b", "1", "1");
  r.linkObjects("a_to_b", "2", "1");

  assert.strictEqual(r.deleteObject("A", "1"), true);
  assert.deepStrictEqual(r.listLinkInstances("a_to_b"), [{ sourceId: "2", targetId: "1" }]);
  assert.ok(r.getObject("B", "1"), "B 1 survives deletion of A 1");

  assert.strictEqual(r.deleteObject("B", "1"), true);
  assert.deepStrictEqual(r.listLinkInstances("a_to_b"), []);
  assert.ok(r.getObject("A", "2"));
  assert.strictEqual(r.deleteObject("B", "1"), false);
  r.close();
});
