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

function ring() {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType(node);
  r.registerLinkType({ name: "next", sourceType: "Node", targetType: "Node", cardinality: "many-to-many" });
  for (const id of ["n1", "n2", "n3"]) r.upsertObject("Node", { id });
  r.linkObjects("next", "n1", "n2");
  r.linkObjects("next", "n2", "n3");
  r.linkObjects("next", "n3", "n1");
  return r;
}

test("traverse terminates on cycles and never returns the start or duplicates", () => {
  const r = ring();
  const reached = r.traverse("Node", "n1", { maxDepth: 10, direction: "out" });
  assert.deepStrictEqual(reached.map((n) => [n.id, n.depth]), [["n2", 1], ["n3", 2]]);
  const both = r.traverse("Node", "n1", { maxDepth: 10, direction: "both" });
  assert.deepStrictEqual(new Set(both.map((n) => n.id)), new Set(["n2", "n3"]));
  assert.strictEqual(both.length, 2);
});

test("findPath follows the shorter direction around a cycle", () => {
  const r = ring();
  const p = r.findPath({ objectType: "Node", id: "n1" }, { objectType: "Node", id: "n3" }, { maxDepth: 3 });
  assert.strictEqual(p?.length, 1);
});
