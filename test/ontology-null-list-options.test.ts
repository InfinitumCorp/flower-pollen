import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("search/lineage/audit listings reject null or malformed options cleanly", () => {
  const o: any = new OntologyRegistry();
  const calls: Array<() => unknown> = [
    () => o.searchObjects("x", null),
    () => o.searchObjects(null),
    () => o.listLineage(null),
    () => o.listLineage([]),
    () => o.listActionAudit(null),
    () => o.listActionAudit([]),
  ];
  for (const c of calls) assert.throws(c, OntologyValidationError);
  o.close();
});
