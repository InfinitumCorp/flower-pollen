import test from "node:test";
import assert from "node:assert";
import { matchesFilter } from "../src/ontology.ts";

test("matchesFilter: null/missing and prototype keys", () => {
  assert.equal(matchesFilter({ a: null }, { property: "a", op: "exists" }), false);
  assert.equal(matchesFilter({}, { property: "a", op: "exists", value: false }), true);
  assert.equal(matchesFilter({}, { property: "a", op: "ne", value: 1 }), true);
  assert.equal(matchesFilter({}, { property: "a", op: "eq", value: undefined }), false);
  assert.equal(matchesFilter({}, { property: "toString", op: "exists" }), false);
});

test("matchesFilter: in/contains/compare", () => {
  assert.equal(matchesFilter({ a: 2 }, { property: "a", op: "in", value: [1, 2] }), true);
  assert.equal(matchesFilter({ a: 2 }, { property: "a", op: "in", value: "2" }), false);
  assert.equal(matchesFilter({ a: "hello" }, { property: "a", op: "contains", value: "ell" }), true);
  assert.equal(matchesFilter({ a: ["x"] }, { property: "a", op: "contains", value: "x" }), true);
  assert.equal(matchesFilter({ a: 5 }, { property: "a", op: "gte", value: 5 }), true);
  assert.equal(matchesFilter({ a: 5 }, { property: "a", op: "lt", value: "x" }), false);
});

test("matchesFilter: unknown op, string ordering, mixed types", () => {
  assert.equal(matchesFilter({ a: 1 }, { property: "a", op: "bogus" as never, value: 1 }), false);
  assert.equal(matchesFilter({ a: "b" }, { property: "a", op: "gt", value: "a" }), true);
  assert.equal(matchesFilter({ a: 1 }, { property: "a", op: "gt", value: "0" }), false);
  assert.equal(matchesFilter({ a: null }, { property: "a", op: "lte", value: 1 }), false);
  assert.equal(matchesFilter({ a: "x" }, { property: "a", op: "contains", value: 1 }), false);
});
