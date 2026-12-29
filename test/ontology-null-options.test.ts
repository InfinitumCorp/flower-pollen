import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("null/invalid options and endpoints raise OntologyValidationError, not TypeError", () => {
  const o: any = new OntologyRegistry();
  const calls: Array<() => unknown> = [
    () => o.getNeighbors("x", "1", null),
    () => o.traverse("x", "1", null),
    () => o.analyzeImpact("a", null),
    () => o.traceUpstream("a", []),
    () => o.findPath(null, null),
    () => o.findPath({ objectType: "x", id: "1" }, { objectType: "x" }),
  ];
  for (const c of calls) assert.throws(c, OntologyValidationError);
  o.close();
});
