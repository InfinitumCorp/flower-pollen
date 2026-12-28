import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry, OntologyValidationError, MAX_TRAVERSE_DEPTH, MAX_SEARCH_LIMIT } from "../src/ontology.ts";
import type { ObjectType } from "../src/ontology.ts";

const station: ObjectType = {
  name: "Station",
  primaryKey: "id",
  properties: { id: { name: "id", type: "string", required: true } },
  schemaVersion: 1,
  metadata: {},
  deprecation: { deprecated: false },
};

function reg() {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType(station);
  return r;
}

test("searchObjects rejects out-of-range limit and offset", () => {
  const r = reg();
  assert.throws(() => r.searchObjects("Station", { limit: 0 }), OntologyValidationError);
  assert.throws(() => r.searchObjects("Station", { limit: MAX_SEARCH_LIMIT + 1 }), OntologyValidationError);
  assert.throws(() => r.searchObjects("Station", { offset: -1 }), OntologyValidationError);
  assert.throws(() => r.searchObjects("Station", { limit: 1.5 }), OntologyValidationError);
});

test("traverse rejects out-of-range depth and node bounds", () => {
  const r = reg();
  r.upsertObject("Station", { id: "s1" });
  assert.throws(() => r.traverse("Station", "s1", { maxDepth: 0 }), OntologyValidationError);
  assert.throws(() => r.traverse("Station", "s1", { maxDepth: MAX_TRAVERSE_DEPTH + 1 }), OntologyValidationError);
  assert.throws(() => r.traverse("Station", "s1", { maxNodes: 10001 }), OntologyValidationError);
  assert.throws(() => r.traverse("Station", "s1", { links: ["NoSuchLink"] }), OntologyValidationError);
  assert.throws(() => r.traverse("Station", "missing"), OntologyValidationError);
  assert.deepStrictEqual(r.traverse("Station", "s1", { maxDepth: MAX_TRAVERSE_DEPTH }), []);
});

test("lineage walks reject out-of-range maxDepth", async () => {
  const { MAX_LINEAGE_DEPTH } = await import("../src/ontology.ts");
  const r = reg();
  for (const bad of [0, -1, 1.5, MAX_LINEAGE_DEPTH + 1]) {
    assert.throws(() => r.analyzeImpact("Station", { maxDepth: bad }), OntologyValidationError);
    assert.throws(() => r.traceUpstream("Station", { maxDepth: bad }), OntologyValidationError);
  }
});

test("analyzeImpact rejects non-integer and NaN maxDepth", () => {
  const r = reg();
  assert.throws(() => r.analyzeImpact("object:Station", { maxDepth: 1.5 }), OntologyValidationError);
  assert.throws(() => r.analyzeImpact("object:Station", { maxDepth: Number.NaN }), OntologyValidationError);
});

test("traverse rejects zero, negative and non-integer maxNodes", () => {
  const r = reg();
  r.upsertObject("Station", { id: "s1" });
  for (const maxNodes of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => r.traverse("Station", "s1", { maxNodes }), OntologyValidationError);
  }
  assert.deepStrictEqual(r.traverse("Station", "s1", { maxNodes: 1 }), []);
});

test("computeMetric rejects duplicate and excessive groupBy", () => {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType({
    ...station,
    properties: {
      id: { name: "id", type: "string", required: true },
      a: { name: "a", type: "string", required: false },
      b: { name: "b", type: "string", required: false },
      c: { name: "c", type: "string", required: false },
      d: { name: "d", type: "string", required: false },
    },
  });
  r.registerMetric({ name: "n", expression: "COUNT(Station)", governedBy: "Ops", computation: { objectType: "Station", aggregation: "count" } });
  assert.throws(() => r.computeMetric("n", { groupBy: ["a", "a"] }), OntologyValidationError);
  assert.throws(() => r.computeMetric("n", { groupBy: ["a", "b", "c", "d"] }), OntologyValidationError);
});

test("listActionAudit tolerates NaN/Infinity limit and afterSeq", () => {
  const r = reg();
  assert.deepStrictEqual(r.listActionAudit({ limit: NaN, afterSeq: NaN }), []);
  assert.deepStrictEqual(r.listActionAudit({ limit: Infinity, afterSeq: -Infinity }), []);
  assert.deepStrictEqual(r.listActionAudit({ afterSeq: -5 }), []);
});
