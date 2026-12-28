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

function setup() {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType(node);
  r.registerLinkType({ name: "next", sourceType: "Node", targetType: "Node", cardinality: "many-to-many" });
  for (const id of ["a", "b", "c"]) r.upsertObject("Node", { id });
  r.linkObjects("next", "a", "b");
  r.linkObjects("next", "b", "c");
  return r;
}

test("getNeighbors filters by direction on a self-referential link", () => {
  const r = setup();
  assert.deepStrictEqual(r.getNeighbors("Node", "b", { direction: "out" }), [{ link: "next", direction: "out", objectType: "Node", id: "c" }]);
  assert.deepStrictEqual(r.getNeighbors("Node", "b", { direction: "in" }), [{ link: "next", direction: "in", objectType: "Node", id: "a" }]);
  const both = r.getNeighbors("Node", "b");
  assert.deepStrictEqual(both.map((n) => `${n.direction}:${n.id}`).sort(), ["in:a", "out:c"]);
  assert.deepStrictEqual(r.getNeighbors("Node", "a", { direction: "in" }), []);
  assert.deepStrictEqual(r.getNeighbors("Node", "b", { link: "missing" }), []);
});
