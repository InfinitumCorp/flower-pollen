import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry } from "../src/ontology.ts";

test("definition getters return undefined for non-string names", () => {
  const o: any = new OntologyRegistry();
  for (const bad of [undefined, null, 5, {}, []]) {
    assert.equal(o.getObjectType(bad), undefined);
    assert.equal(o.getLinkType(bad), undefined);
    assert.equal(o.getMetric(bad), undefined);
    assert.equal(o.getActionType(bad), undefined);
  }
  o.close();
});

test("getObject returns undefined for non-string type or id", () => {
  const o: any = new OntologyRegistry();
  for (const bad of [undefined, null, 5, {}]) {
    assert.equal(o.getObject(bad, "x"), undefined);
    assert.equal(o.getObject("X", bad), undefined);
  }
  o.close();
});
