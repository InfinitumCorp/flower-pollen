import { test } from "node:test";
import assert from "node:assert/strict";
import { ontologyToolDescriptors } from "../src/ontology-tools.ts";

test("tool descriptors: mutating a returned descriptor deeply never leaks into later calls", () => {
  const baseline = JSON.stringify(ontologyToolDescriptors());
  const a = ontologyToolDescriptors();
  for (const t of a) {
    t.name = "tampered";
    t.path = "/evil";
    (t.inputSchema as { properties: Record<string, unknown> }).properties.injected = { type: "string" };
    const req = (t.inputSchema as { required?: string[] }).required;
    if (req) req.push("injected");
  }
  assert.equal(JSON.stringify(ontologyToolDescriptors()), baseline);
});
