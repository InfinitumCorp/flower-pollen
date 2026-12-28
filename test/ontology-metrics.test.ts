import test from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";
import type { ObjectType, MetricDefinition } from "../src/ontology.ts";

const aircraft: ObjectType = {
  name: "Aircraft",
  primaryKey: "id",
  properties: {
    id: { name: "id", type: "string", required: true },
    battery: { name: "battery", type: "number", required: true },
    model: { name: "model", type: "string", required: false },
    station: { name: "station", type: "string", required: false },
    airborne: { name: "airborne", type: "boolean", required: false },
    tags: { name: "tags", type: "array", required: false },
  },
  schemaVersion: 1,
  metadata: {},
  deprecation: { deprecated: false },
};

const avgBattery: MetricDefinition = {
  name: "fleet_avg_battery",
  expression: "AVG(Aircraft.battery)",
  governedBy: "FleetOps",
  computation: { objectType: "Aircraft", aggregation: "avg", property: "battery" },
};

function fleet(path = ":memory:") {
  const r = new OntologyRegistry(path);
  r.registerObjectType(aircraft);
  r.upsertObject("Aircraft", { id: "a1", battery: 90, model: "POLLEN-X", station: "s1", airborne: true });
  r.upsertObject("Aircraft", { id: "a2", battery: 40, model: "POLLEN-X", station: "s1", airborne: false });
  r.upsertObject("Aircraft", { id: "a3", battery: 65, station: "s2", airborne: true });
  r.upsertObject("Aircraft", { id: "a4", battery: 10, model: "POLLEN-S", station: "s2", airborne: false });
  return r;
}

test("computeMetric: ungrouped canonical aggregations", () => {
  const r = fleet();
  r.registerMetric(avgBattery);
  r.registerMetric({ name: "aircraft_count", expression: "COUNT(Aircraft)", governedBy: "FleetOps", computation: { objectType: "Aircraft", aggregation: "count" } });
  r.registerMetric({ name: "models_known", expression: "COUNT(Aircraft.model)", governedBy: "FleetOps", computation: { objectType: "Aircraft", aggregation: "count", property: "model" } });
  r.registerMetric({ name: "model_variety", expression: "COUNT(DISTINCT Aircraft.model)", governedBy: "FleetOps", computation: { objectType: "Aircraft", aggregation: "count_distinct", property: "model" } });
  r.registerMetric({ name: "battery_total", expression: "SUM(Aircraft.battery)", governedBy: "FleetOps", computation: { objectType: "Aircraft", aggregation: "sum", property: "battery" } });
  r.registerMetric({ name: "battery_min", expression: "MIN(Aircraft.battery)", governedBy: "FleetOps", computation: { objectType: "Aircraft", aggregation: "min", property: "battery" } });
  r.registerMetric({ name: "battery_max", expression: "MAX(Aircraft.battery)", governedBy: "FleetOps", computation: { objectType: "Aircraft", aggregation: "max", property: "battery" } });
  const v = (n: string) => r.computeMetric(n).groups[0].value;
  assert.strictEqual(v("fleet_avg_battery"), 51.25);
  assert.strictEqual(v("aircraft_count"), 4);
  assert.strictEqual(v("models_known"), 3);
  assert.strictEqual(v("model_variety"), 2);
  assert.strictEqual(v("battery_total"), 205);
  assert.strictEqual(v("battery_min"), 10);
  assert.strictEqual(v("battery_max"), 90);
  const res = r.computeMetric("fleet_avg_battery");
  assert.deepStrictEqual({ ...res, groups: undefined }, { metric: "fleet_avg_battery", version: 1, objectType: "Aircraft", aggregation: "avg", property: "battery", groupBy: [], groups: undefined });
  assert.strictEqual(res.groups[0].count, 4);
  assert.deepStrictEqual(r.listMetrics().map((m) => m.name), ["aircraft_count", "battery_max", "battery_min", "battery_total", "fleet_avg_battery", "model_variety", "models_known"]);
});

test("computeMetric: group-by, boolean keys, null groups and caller filters", () => {
  const r = fleet();
  r.registerMetric(avgBattery);
  assert.deepStrictEqual(r.computeMetric("fleet_avg_battery", { groupBy: ["station"] }).groups, [
    { key: { station: "s1" }, value: 65, count: 2 },
    { key: { station: "s2" }, value: 37.5, count: 2 },
  ]);
  assert.deepStrictEqual(r.computeMetric("fleet_avg_battery", { groupBy: ["airborne"] }).groups, [
    { key: { airborne: false }, value: 25, count: 2 },
    { key: { airborne: true }, value: 77.5, count: 2 },
  ]);
  // Objects without a model form a trailing null group.
  assert.deepStrictEqual(r.computeMetric("fleet_avg_battery", { groupBy: ["model"] }).groups.map((g) => g.key.model), ["POLLEN-S", "POLLEN-X", null]);
  assert.deepStrictEqual(r.computeMetric("fleet_avg_battery", { groupBy: ["station", "airborne"], limit: 2 }).groups, [
    { key: { station: "s1", airborne: false }, value: 40, count: 1 },
    { key: { station: "s1", airborne: true }, value: 90, count: 1 },
  ]);
  const narrowed = r.computeMetric("fleet_avg_battery", { where: [{ property: "station", op: "eq", value: "s2" }] });
  assert.deepStrictEqual(narrowed.groups, [{ key: {}, value: 37.5, count: 2 }]);
  // Nothing matches: avg is null, count 0.
  assert.deepStrictEqual(r.computeMetric("fleet_avg_battery", { where: [{ property: "battery", op: "gt", value: 1000 }] }).groups, [{ key: {}, value: null, count: 0 }]);
});

test("computeMetric: governed filters always apply and cannot be widened", () => {
  const r = fleet();
  r.registerMetric({
    name: "airborne_avg_battery",
    expression: "AVG(Aircraft.battery) WHERE airborne",
    governedBy: "FleetOps",
    computation: { objectType: "Aircraft", aggregation: "avg", property: "battery", where: [{ property: "airborne", op: "eq", value: true }] },
  });
  assert.deepStrictEqual(r.computeMetric("airborne_avg_battery").groups, [{ key: {}, value: 77.5, count: 2 }]);
  // A caller asking for grounded aircraft gets the intersection (empty), never the grounded average.
  assert.deepStrictEqual(r.computeMetric("airborne_avg_battery", { where: [{ property: "airborne", op: "eq", value: false }] }).groups, [{ key: {}, value: null, count: 0 }]);
});

test("registerMetric/computeMetric: validation and refusal", () => {
  const r = fleet();
  const bad = (computation: MetricDefinition["computation"]) => () => r.registerMetric({ name: "bad", expression: "x", governedBy: "FleetOps", computation });
  assert.throws(bad({ objectType: "Nope", aggregation: "count" }), /object type Nope not found/);
  assert.throws(bad({ objectType: "Aircraft", aggregation: "avg", property: "model" }), /avg needs a number property; model is string/);
  assert.throws(bad({ objectType: "Aircraft", aggregation: "sum" }), /sum needs a property/);
  assert.throws(bad({ objectType: "Aircraft", aggregation: "max", property: "tags" }), /max needs a number or string property/);
  assert.throws(bad({ objectType: "Aircraft", aggregation: "count_distinct", property: "secret" }), /secret is not a property of Aircraft/);
  assert.throws(bad({ objectType: "Aircraft", aggregation: "count", where: [{ property: "battery", op: "gt", value: "high" }] }), /battery gt needs a number value/);
  assert.throws(() => r.registerMetric({ name: "v", expression: "x", governedBy: "FleetOps", version: 2 }), /version needs a computation/);
  assert.strictEqual(r.getMetric("bad"), undefined);

  r.registerMetric(avgBattery);
  r.registerMetric({ name: "doc_only", expression: "see wiki", governedBy: "FleetOps" });
  assert.throws(() => r.computeMetric("doc_only"), /documentation-only/);
  assert.throws(() => r.computeMetric("missing"), /Metric missing not found/);
  assert.throws(() => r.computeMetric("fleet_avg_battery", { groupBy: ["tags"] }), /array is not groupable/);
  assert.throws(() => r.computeMetric("fleet_avg_battery", { groupBy: ["nope"] }), /cannot group by nope/);
  assert.throws(() => r.computeMetric("fleet_avg_battery", { groupBy: ["id", "model", "station", "airborne"] }), /at most 3/);
  assert.throws(() => r.computeMetric("fleet_avg_battery", { groupBy: ["model", "model"] }), /distinct/);
  assert.throws(() => r.computeMetric("fleet_avg_battery", { limit: 0 }), /limit must be/);
  assert.throws(() => r.computeMetric("fleet_avg_battery", { limit: 1.5 }), /limit must be/);
  assert.throws(() => r.computeMetric("fleet_avg_battery", { limit: 1001 }), /limit must be/);
  assert.throws(() => r.computeMetric("fleet_avg_battery", { groupBy: ['model") , (SELECT 1'] }), OntologyValidationError);
});

test("registerMetric: one canonical computation per version", () => {
  const r = fleet();
  r.registerMetric(avgBattery);
  r.registerMetric(avgBattery); // same computation, same version: idempotent
  const changed: MetricDefinition = { ...avgBattery, computation: { objectType: "Aircraft", aggregation: "max", property: "battery" } };
  assert.throws(() => r.registerMetric(changed), /bump the version/);
  assert.strictEqual(r.computeMetric("fleet_avg_battery").groups[0].value, 51.25);
  r.registerMetric({ ...changed, version: 2 });
  assert.strictEqual(r.computeMetric("fleet_avg_battery").version, 2);
  assert.strictEqual(r.computeMetric("fleet_avg_battery").groups[0].value, 90);
  assert.throws(() => r.registerMetric(avgBattery), /version 1 would go back/);
});

test("metrics persist and older ontology files are migrated", () => {
  const dir = mkdtempSync(join(tmpdir(), "ontology-metrics-"));
  try {
    const file = join(dir, "o.db");
    const r = fleet(file);
    r.registerMetric(avgBattery);
    r.close();
    const again = new OntologyRegistry(file);
    assert.deepStrictEqual(again.getMetric("fleet_avg_battery"), { ...avgBattery, description: undefined, version: 1 });
    assert.strictEqual(again.computeMetric("fleet_avg_battery").groups[0].value, 51.25);
    again.close();

    // A file written before metric computations existed has no computation/version columns.
    const legacy = join(dir, "legacy.db");
    const db = new DatabaseSync(legacy);
    db.exec("CREATE TABLE ontology_metrics (name TEXT PRIMARY KEY, expression TEXT NOT NULL, governed_by TEXT NOT NULL, description TEXT)");
    db.prepare("INSERT INTO ontology_metrics VALUES (?, ?, ?, ?)").run("old", "AVG(x)", "Ops", null);
    db.close();
    const migrated = fleet(legacy);
    assert.deepStrictEqual(migrated.getMetric("old"), { name: "old", expression: "AVG(x)", governedBy: "Ops", description: undefined });
    migrated.registerMetric(avgBattery);
    assert.strictEqual(migrated.computeMetric("fleet_avg_battery").groups[0].value, 51.25);
    migrated.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registerMetric: a governed computation cannot be dropped by a documentation-only re-registration", () => {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType({ name: "Aircraft", primaryKey: "id", properties: { id: { name: "id", type: "string", required: true }, battery: { name: "battery", type: "number", required: false } }, schemaVersion: 1, metadata: {}, deprecation: { deprecated: false } });
  r.registerMetric({ name: "m", expression: "AVG(Aircraft.battery)", governedBy: "FleetOps", computation: { objectType: "Aircraft", aggregation: "avg", property: "battery" } });
  assert.throws(() => r.registerMetric({ name: "m", expression: "whatever", governedBy: "FleetOps" }), /cannot be replaced by a documentation-only/);
  assert.strictEqual(r.computeMetric("m").aggregation, "avg");
  r.close();
});

test("computeMetric/searchObjects: null options and null filter entries are validation errors, not TypeErrors", () => {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType({ name: "Aircraft", primaryKey: "id", properties: { id: { name: "id", type: "string", required: true }, battery: { name: "battery", type: "number", required: false } }, schemaVersion: 1, metadata: {}, deprecation: { deprecated: false } });
  r.registerMetric({ name: "m", expression: "COUNT(Aircraft)", governedBy: "FleetOps", computation: { objectType: "Aircraft", aggregation: "count" } });
  assert.throws(() => r.computeMetric("m", null as any), OntologyValidationError);
  assert.throws(() => r.computeMetric("m", [] as any), /options must be an object/);
  for (const bad of [null, 5, "x", [], {}]) {
    assert.throws(() => r.computeMetric("m", { where: [bad as any] }), OntologyValidationError);
    assert.throws(() => r.searchObjects("Aircraft", { where: [bad as any] }), OntologyValidationError);
  }
  assert.strictEqual(r.computeMetric("m").groups[0].value, 0);
  r.close();
});
