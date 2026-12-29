import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry } from "../src/ontology.ts";

test("listActionAudit clamps junk limit/afterSeq instead of throwing", () => {
  const r: any = new OntologyRegistry();
  for (const opts of [{ limit: "x" }, { limit: -5 }, { limit: NaN }, { afterSeq: "a" }, { afterSeq: -3 }, { limit: Infinity }]) {
    assert.deepEqual(r.listActionAudit(opts), []);
  }
  assert.deepEqual(r.verifyActionAudit().ok, true);
  r.close();
});
