import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";

test("mutators and listers reject null/undefined args with OntologyValidationError", () => {
  const o: any = new OntologyRegistry();
  const calls: Array<() => unknown> = [
    () => o.deleteObject(null, null),
    () => o.upsertObject(null, null),
    () => o.linkObjects(null, null, null),
    () => o.unlinkObjects(undefined, 1, 2),
    () => o.listLinkInstances(null),
    () => o.listObjectIds(null),
    () => o.listLineage(null),
    () => o.listActionAudit(null),
    () => o.registerActionType(null),
    () => o.addLineageEdge(null),
  ];
  for (const c of calls) assert.throws(c, OntologyValidationError);
  o.close();
});

test("getters with null names return undefined instead of throwing", () => {
  const o: any = new OntologyRegistry();
  assert.equal(o.getObject(null, null), undefined);
  assert.equal(o.getActionType(null), undefined);
  assert.equal(o.getLinkType(null), undefined);
  assert.equal(o.getMetric(null), undefined);
  o.close();
});
