import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry } from "../src/ontology.ts";

test("close() is idempotent and safe to call repeatedly", () => {
  const r = new OntologyRegistry();
  r.close();
  assert.doesNotThrow(() => r.close());
  assert.doesNotThrow(() => r.close());
});
