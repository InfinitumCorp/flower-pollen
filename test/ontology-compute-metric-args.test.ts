import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("computeMetric rejects malformed names/options with OntologyValidationError", () => {
  const o: any = new OntologyRegistry();
  const cases: unknown[][] = [
    [null], [undefined, null], ["m", null], ["m", { groupBy: 5 }],
    ["m", { groupBy: [1] }], ["m", { where: 5 }], ["m", { groupBy: "x" }], [{}, {}],
  ];
  for (const a of cases) assert.throws(() => o.computeMetric(...a), OntologyValidationError);
  o.close();
});
