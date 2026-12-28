import test from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";
import type { ObjectType } from "../src/ontology.ts";

const station: ObjectType = {
  name: "Station",
  primaryKey: "id",
  properties: {
    id: { name: "id", type: "string", required: true },
    name: { name: "name", type: "string", required: true },
    online: { name: "online", type: "boolean", required: false },
  },
  schemaVersion: 1,
  metadata: {},
  deprecation: { deprecated: false },
};

const aircraft: ObjectType = {
  name: "Aircraft",
  primaryKey: "id",
  properties: {
    id: { name: "id", type: "string", required: true },
    battery: { name: "battery", type: "number", required: true },
    model: { name: "model", type: "string", required: false },
    tags: { name: "tags", type: "array", required: false },
    meta: { name: "meta", type: "object", required: false },
  },
  schemaVersion: 1,
  metadata: {},
  deprecation: { deprecated: false },
};

function fleet(path = ":memory:") {
  const r = new OntologyRegistry(path);
  r.registerObjectType(station);
  r.registerObjectType(aircraft);
  r.registerLinkType({ name: "station_aircraft", sourceType: "Station", targetType: "Aircraft", cardinality: "one-to-many" });
  r.registerLinkType({ name: "aircraft_peer", sourceType: "Aircraft", targetType: "Aircraft", cardinality: "many-to-many" });
  r.upsertObject("Station", { id: "s1", name: "North", online: true });
  r.upsertObject("Station", { id: "s2", name: "South", online: false });
  r.upsertObject("Aircraft", { id: "a1", battery: 90, model: "POLLEN-X", tags: ["survey", "night"] });
  r.upsertObject("Aircraft", { id: "a2", battery: 40, model: "POLLEN-X", tags: ["survey"] });
  r.upsertObject("Aircraft", { id: "a3", battery: 65, tags: [] });
  r.upsertObject("Aircraft", { id: "a4", battery: 10, model: "POLLEN-S" });
  r.linkObjects("station_aircraft", "s1", "a1");
  r.linkObjects("station_aircraft", "s1", "a2");
  r.linkObjects("station_aircraft", "s2", "a3");
  r.linkObjects("aircraft_peer", "a2", "a3");
  r.linkObjects("aircraft_peer", "a3", "a4");
  return r;
}

const ids = (res: { objects: Record<string, unknown>[] }) => res.objects.map((o) => o.id);

test("searchObjects filters with typed operators", () => {
  const r = fleet();
  assert.deepStrictEqual(ids(r.searchObjects("Aircraft")), ["a1", "a2", "a3", "a4"]);
  assert.deepStrictEqual(ids(r.searchObjects("Aircraft", { where: [{ property: "battery", op: "gte", value: 40 }] })), ["a1", "a2", "a3"]);
  assert.deepStrictEqual(ids(r.searchObjects("Aircraft", { where: [{ property: "battery", op: "lt", value: 40 }] })), ["a4"]);
  assert.deepStrictEqual(ids(r.searchObjects("Aircraft", {
    where: [{ property: "model", op: "eq", value: "POLLEN-X" }, { property: "battery", op: "gt", value: 50 }],
  })), ["a1"]);
  // ne also matches objects where the property is absent
  assert.deepStrictEqual(ids(r.searchObjects("Aircraft", { where: [{ property: "model", op: "ne", value: "POLLEN-X" }] })), ["a3", "a4"]);
  assert.deepStrictEqual(ids(r.searchObjects("Aircraft", { where: [{ property: "id", op: "in", value: ["a4", "a2", "zz"] }] })), ["a2", "a4"]);
  assert.deepStrictEqual(ids(r.searchObjects("Aircraft", { where: [{ property: "model", op: "contains", value: "-S" }] })), ["a4"]);
  assert.deepStrictEqual(ids(r.searchObjects("Aircraft", { where: [{ property: "tags", op: "contains", value: "survey" }] })), ["a1", "a2"]);
  assert.deepStrictEqual(ids(r.searchObjects("Aircraft", { where: [{ property: "model", op: "exists" }] })), ["a1", "a2", "a4"]);
  assert.deepStrictEqual(ids(r.searchObjects("Aircraft", { where: [{ property: "model", op: "exists", value: false }] })), ["a3"]);
  assert.deepStrictEqual(ids(r.searchObjects("Station", { where: [{ property: "online", op: "eq", value: true }] })), ["s1"]);
  assert.deepStrictEqual(ids(r.searchObjects("Station", { where: [{ property: "online", op: "eq", value: false }] })), ["s2"]);
});

test("searchObjects orders and pages, reporting the full match count", () => {
  const r = fleet();
  const page1 = r.searchObjects("Aircraft", { orderBy: { property: "battery", direction: "desc" }, limit: 2 });
  assert.strictEqual(page1.total, 4);
  assert.deepStrictEqual(ids(page1), ["a1", "a3"]);
  const page2 = r.searchObjects("Aircraft", { orderBy: { property: "battery", direction: "desc" }, limit: 2, offset: 2 });
  assert.deepStrictEqual(ids(page2), ["a2", "a4"]);
  // objects missing the order property sort last
  assert.deepStrictEqual(ids(r.searchObjects("Aircraft", { orderBy: { property: "model" } })), ["a4", "a1", "a2", "a3"]);
});

test("searchObjects refuses undeclared properties, mistyped values and bad paging", () => {
  const r = fleet();
  const bad = (opts: Parameters<OntologyRegistry["searchObjects"]>[1], re: RegExp) =>
    assert.throws(() => r.searchObjects("Aircraft", opts), (e: unknown) => e instanceof OntologyValidationError && re.test(e.message));
  bad({ where: [{ property: "secret", op: "eq", value: 1 }] }, /secret is not a property of Aircraft/);
  bad({ where: [{ property: "battery", op: "eq", value: "90" }] }, /battery eq needs a number value/);
  bad({ where: [{ property: "battery", op: "in", value: [] }] }, /battery in needs 1-500 number values/);
  bad({ where: [{ property: "meta", op: "eq", value: {} }] }, /meta eq needs a object value/);
  bad({ where: [{ property: "battery", op: "contains", value: 9 }] }, /contains needs/);
  bad({ where: [{ property: "battery", op: "like" as never, value: 9 }] }, /unknown filter op like/);
  bad({ orderBy: { property: "tags" } }, /array is not orderable/);
  bad({ orderBy: { property: "battery", direction: "sideways" as never } }, /direction must be asc or desc/);
  bad({ limit: 0 }, /limit must be/);
  bad({ limit: 5000 }, /limit must be/);
  bad({ offset: -1 }, /offset must be/);
  // a property name with SQL/JSON-path metacharacters is refused before reaching SQL
  bad({ where: [{ property: "id') OR 1=1 --", op: "eq", value: "x" }] }, /is not a property/);
  assert.throws(() => r.searchObjects("Ghost"), /Ghost not found/);
});

test("traverse walks multiple hops with a depth limit and shortest paths", () => {
  const r = fleet();
  const one = r.traverse("Station", "s1", { maxDepth: 1 });
  assert.deepStrictEqual(one.map((n) => [n.id, n.depth]), [["a1", 1], ["a2", 1]]);

  const three = r.traverse("Station", "s1", { maxDepth: 3 });
  assert.deepStrictEqual(three.map((n) => [n.id, n.depth]), [["a1", 1], ["a2", 1], ["a3", 2], ["a4", 3], ["s2", 3]]);
  const s2 = three.find((n) => n.id === "s2")!;
  assert.deepStrictEqual(s2.path.map((p) => `${p.link}:${p.direction}:${p.id}`), [
    "station_aircraft:out:a2", "aircraft_peer:out:a3", "station_aircraft:in:s2",
  ]);

  // link and direction filters
  assert.deepStrictEqual(r.traverse("Aircraft", "a2", { maxDepth: 5, links: ["aircraft_peer"], direction: "out" }).map((n) => n.id), ["a3", "a4"]);
  assert.deepStrictEqual(r.traverse("Aircraft", "a4", { maxDepth: 5, links: ["aircraft_peer"], direction: "out" }), []);
  // node cap
  assert.strictEqual(r.traverse("Station", "s1", { maxDepth: 5, maxNodes: 2 }).length, 2);

  assert.throws(() => r.traverse("Station", "s1", { maxDepth: 0 }), /maxDepth must be/);
  assert.throws(() => r.traverse("Station", "s1", { maxDepth: 11 }), /maxDepth must be/);
  assert.throws(() => r.traverse("Station", "s1", { links: ["nope"] }), /nope not found/);
  assert.throws(() => r.traverse("Station", "zz"), /Station zz not found/);
});

test("findPath returns the shortest path or undefined beyond the depth limit", () => {
  const r = fleet();
  const path = r.findPath({ objectType: "Station", id: "s1" }, { objectType: "Aircraft", id: "a4" }, { maxDepth: 4 });
  assert.deepStrictEqual(path?.map((p) => p.id), ["a2", "a3", "a4"]);
  assert.strictEqual(r.findPath({ objectType: "Station", id: "s1" }, { objectType: "Aircraft", id: "a4" }, { maxDepth: 2 }), undefined);
  assert.deepStrictEqual(r.findPath({ objectType: "Station", id: "s1" }, { objectType: "Station", id: "s1" }), []);
});

test("search and traversal work after reopening a file-backed registry", () => {
  const dir = mkdtempSync(join(tmpdir(), "ontology-query-"));
  try {
    const file = join(dir, "ontology.db");
    fleet(file).close();
    const r = new OntologyRegistry(file);
    assert.deepStrictEqual(ids(r.searchObjects("Aircraft", { where: [{ property: "tags", op: "contains", value: "night" }] })), ["a1"]);
    assert.deepStrictEqual(r.traverse("Station", "s2", { maxDepth: 2 }).map((n) => n.id), ["a3", "a2", "a4"]);
    r.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("traversal terminates on cycles and findPath honours link and direction filters", () => {
  const r = fleet();
  r.linkObjects("aircraft_peer", "a4", "a2"); // closes a2 -> a3 -> a4 -> a2
  const reached = r.traverse("Aircraft", "a2", { maxDepth: 10, links: ["aircraft_peer"], direction: "out" });
  assert.deepStrictEqual(reached.map((n) => [n.id, n.depth]), [["a3", 1], ["a4", 2]]);
  const from = { objectType: "Aircraft", id: "a2" };
  assert.deepStrictEqual(r.findPath(from, { objectType: "Aircraft", id: "a4" }, { links: ["aircraft_peer"], direction: "out" })?.map((p) => p.id), ["a3", "a4"]);
  // the station link is excluded, so s1 is unreachable from a2 when only peers are followed
  assert.strictEqual(r.findPath(from, { objectType: "Station", id: "s1" }, { links: ["aircraft_peer"] }), undefined);
  // an unknown target is simply unreachable, not an error
  assert.strictEqual(r.findPath(from, { objectType: "Aircraft", id: "nope" }), undefined);
});

test("deleteObject cascades link instances and persists across reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "ontology-del-"));
  try {
    const file = join(dir, "ontology.db");
    const r = fleet(file);
    assert.strictEqual(r.deleteObject("Aircraft", "a1"), true);
    assert.strictEqual(r.getObject("Aircraft", "a1"), undefined);
    assert.ok(!r.listLinkInstances("station_aircraft").some((l) => l.targetId === "a1"));
    assert.ok(!r.traverse("Station", "s1", { maxDepth: 3 }).some((n) => n.id === "a1"));
    r.close();
    const r2 = new OntologyRegistry(file);
    assert.strictEqual(r2.getObject("Aircraft", "a1"), undefined);
    assert.ok(!r2.listLinkInstances("station_aircraft").some((l) => l.targetId === "a1"));
    r2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unlinkObjects rejects an unknown link type instead of silently returning false", () => {
  const r = new OntologyRegistry(":memory:");
  assert.throws(() => r.unlinkObjects("NoSuchLink", "a", "b"), OntologyValidationError);
  r.close();
});
