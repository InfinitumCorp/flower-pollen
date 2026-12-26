import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry } from "../src/ontology.ts";
import type { ObjectType } from "../src/ontology.ts";

const node: ObjectType = {
  name: "Node",
  primaryKey: "id",
  properties: { id: { name: "id", type: "string", required: true } },
  schemaVersion: 1,
  metadata: {},
  deprecation: { deprecated: false },
};

function chain() {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType(node);
  r.registerLinkType({ name: "next", sourceType: "Node", targetType: "Node", cardinality: "many-to-many" });
  for (const id of ["a", "b", "c", "d"]) r.upsertObject("Node", { id });
  r.linkObjects("next", "a", "b");
  r.linkObjects("next", "b", "c");
  r.linkObjects("next", "c", "d");
  return r;
}

test("findPath respects maxDepth and returns shortest path", () => {
  const r = chain();
  const from = { objectType: "Node", id: "a" };
  assert.strictEqual(r.findPath(from, { objectType: "Node", id: "d" }, { maxDepth: 2 }), undefined);
  const p = r.findPath(from, { objectType: "Node", id: "d" }, { maxDepth: 3 });
  assert.ok(p);
  assert.strictEqual(p.length, 3);
  assert.deepStrictEqual(r.findPath(from, from), []);
});
