import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("register* and addLineageEdge reject malformed input with OntologyValidationError", () => {
  const o = new OntologyRegistry(":memory:") as any;
  try {
    for (const fn of [
      () => o.registerObjectType(null),
      () => o.registerObjectType({ name: 5 }),
      () => o.registerLinkType(null),
      () => o.registerMetric(null),
      () => o.registerActionType(undefined),
      () => o.addLineageEdge("nope"),
    ]) {
      assert.throws(fn, (e: unknown) => e instanceof OntologyValidationError && (e as OntologyValidationError).problems.length > 0);
    }
  } finally {
    o.close();
  }
});
