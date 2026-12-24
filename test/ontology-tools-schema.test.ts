import { test } from "node:test";
import assert from "node:assert/strict";
import { ontologyToolDescriptors } from "../src/ontology-tools.ts";

test("tool descriptors: unique snake_case names, required fields declared, methods valid", () => {
  const tools = ontologyToolDescriptors();
  const names = tools.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, "duplicate tool names");
  for (const t of tools) {
    assert.match(t.name, /^ontology_[a-z_]+$/);
    assert.ok(t.description.length > 10, `${t.name} needs a description`);
    assert.ok(["GET", "POST", "PUT", "PATCH", "DELETE"].includes(t.method));
    assert.ok(t.path.startsWith("/v1/ontology"), `${t.name} path`);
    const schema = t.inputSchema as { type: string; properties: Record<string, unknown>; required?: string[] };
    assert.equal(schema.type, "object");
    for (const r of schema.required ?? []) assert.ok(r in schema.properties, `${t.name}: required ${r} not in properties`);
  }
});

test("tool descriptors: every {placeholder} in a path is a declared input property", () => {
  for (const t of ontologyToolDescriptors()) {
    const props = (t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    for (const m of t.path.matchAll(/\{(\w+)\}/g)) {
      assert.ok(m[1] in props, `${t.name}: path placeholder ${m[1]} missing from inputSchema`);
    }
  }
});

test("tool descriptors: deterministic across calls and JSON round-trip safe", () => {
  const a = ontologyToolDescriptors();
  const b = ontologyToolDescriptors();
  assert.deepEqual(a, b);
  assert.deepEqual(JSON.parse(JSON.stringify(a)), a);
  assert.notEqual(a, b, "each call must return a fresh array so callers cannot mutate shared state");
});
