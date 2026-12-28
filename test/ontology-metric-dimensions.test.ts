import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";
import type { ObjectType } from "../src/ontology.ts";

const t = (name: string, props: Record<string, "string" | "number" | "boolean" | "array">): ObjectType => ({
  name,
  primaryKey: "id",
  properties: Object.fromEntries(Object.entries(props).map(([k, v]) => [k, { name: k, type: v, required: k === "id" }])),
  schemaVersion: 1,
  metadata: {},
  deprecation: { deprecated: false },
});

function world() {
  const r = new OntologyRegistry(":memory:");
  r.registerObjectType(t("Station", { id: "string", region: "string", online: "boolean", tags: "array" }));
  r.registerObjectType(t("Aircraft", { id: "string", battery: "number" }));
  r.registerLinkType({ name: "AircraftAtStation", sourceType: "Aircraft", targetType: "Station", cardinality: "many-to-one" });
  r.registerLinkType({ name: "StationHostsAircraft", sourceType: "Station", targetType: "Aircraft", cardinality: "one-to-many" });
  r.registerLinkType({ name: "Peers", sourceType: "Aircraft", targetType: "Aircraft", cardinality: "many-to-many" });
  r.upsertObject("Station", { id: "s1", region: "north", online: true });
  r.upsertObject("Station", { id: "s2", region: "south", online: false });
  for (const [id, b] of [["a1", 90], ["a2", 50], ["a3", 20], ["a4", 70]] as const) r.upsertObject("Aircraft", { id, battery: b });
  r.linkObjects("AircraftAtStation", "a1", "s1");
  r.linkObjects("AircraftAtStation", "a2", "s1");
  r.linkObjects("AircraftAtStation", "a3", "s2");
  r.registerMetric({ name: "avg_battery", expression: "AVG(Aircraft.battery)", governedBy: "ops", computation: { objectType: "Aircraft", aggregation: "avg", property: "battery" } });
  return r;
}

test("link dimension groups by a related object's property (outbound to-one link)", () => {
  const r = world();
  const res = r.computeMetric("avg_battery", { groupBy: ["AircraftAtStation.region"] });
  assert.deepStrictEqual(res.groupBy, ["AircraftAtStation.region"]);
  assert.deepStrictEqual(res.groups, [
    { key: { "AircraftAtStation.region": "north" }, value: 70, count: 2 },
    { key: { "AircraftAtStation.region": "south" }, value: 20, count: 1 },
    { key: { "AircraftAtStation.region": null }, value: 70, count: 1 },
  ]);
  r.close();
});

test("link dimension mixes with local dims, boolean targets and caller filters", () => {
  const r = world();
  const res = r.computeMetric("avg_battery", { groupBy: ["AircraftAtStation.online"], where: [{ property: "battery", op: "gte", value: 50 } as any] });
  assert.deepStrictEqual(res.groups.map((g) => [g.key["AircraftAtStation.online"], g.count]), [[true, 2], [null, 1]]);
  r.close();
});

test("link dimension rejects to-many, unknown and untouched links", () => {
  const r = world();
  for (const g of ["StationHostsAircraft.battery", "Peers.battery", "Nope.region", "AircraftAtStation.tags", "AircraftAtStation.missing"]) {
    assert.throws(() => r.computeMetric("avg_battery", { groupBy: [g] }), OntologyValidationError, g);
  }
  r.close();
});

test("link dimension resolves an inbound one-to-many link from the target side", () => {
  const r = world();
  r.linkObjects("StationHostsAircraft", "s1", "a1");
  r.linkObjects("StationHostsAircraft", "s1", "a4");
  r.linkObjects("StationHostsAircraft", "s2", "a3");
  const res = r.computeMetric("avg_battery", { groupBy: ["StationHostsAircraft.region"] });
  assert.deepStrictEqual(res.groups, [
    { key: { "StationHostsAircraft.region": "north" }, value: 80, count: 2 },
    { key: { "StationHostsAircraft.region": "south" }, value: 20, count: 1 },
    { key: { "StationHostsAircraft.region": null }, value: 50, count: 1 },
  ]);
  r.close();
});

test("link dimension rejects duplicates and honours the group limit", () => {
  const r = world();
  assert.throws(
    () => r.computeMetric("avg_battery", { groupBy: ["AircraftAtStation.region", "AircraftAtStation.region"] }),
    OntologyValidationError,
  );
  const res = r.computeMetric("avg_battery", { groupBy: ["AircraftAtStation.region"], limit: 2 });
  assert.strictEqual(res.groups.length, 2);
  assert.deepStrictEqual(res.groups.map((g) => g.key["AircraftAtStation.region"]), ["north", "south"]);
  assert.throws(() => r.computeMetric("avg_battery", { groupBy: ["AircraftAtStation.region"], limit: 0 }), OntologyValidationError);
});

test("groupBy rejects inherited/prototype names on local and link dimensions", () => {
  const r = world();
  for (const g of ["constructor", "__proto__", "toString", "AircraftAtStation.constructor", "AircraftAtStation.__proto__", "Nope.region"]) {
    assert.throws(() => r.computeMetric("avg_battery", { groupBy: [g] }), OntologyValidationError, g);
  }
});

test("groupBy rejects non-scalar (array) properties locally and over links", () => {
  const r = world();
  assert.throws(() => r.computeMetric("avg_battery", { groupBy: ["AircraftAtStation.tags"] }), OntologyValidationError);
  r.registerMetric({ name: "station_count", expression: "COUNT(Station)", governedBy: "ops", computation: { objectType: "Station", aggregation: "count" } });
  assert.throws(() => r.computeMetric("station_count", { groupBy: ["tags"] }), /not groupable/);
  r.close();
});

test("object types reject dotted property names (reserved for link dimensions)", () => {
  const r = new OntologyRegistry(":memory:");
  assert.throws(() => r.registerObjectType(t("Odd", { id: "string", "a.b": "string" })), OntologyValidationError);
});

test("caller filters narrow a link-dimension metric without changing group keys", () => {
  const r = world();
  const res = r.computeMetric("avg_battery", {
    groupBy: ["AircraftAtStation.region"],
    where: [{ property: "battery", op: "gte", value: 50 }],
  });
  assert.deepStrictEqual(res.groups, [
    { key: { "AircraftAtStation.region": "north" }, value: 70, count: 2 },
    { key: { "AircraftAtStation.region": null }, value: 70, count: 1 },
  ]);
});

test("link dimension works over a self-referential many-to-one link", () => {
  const r = world();
  r.registerObjectType(t("Node", { id: "string", name: "string", load: "number" } as any));
  r.registerLinkType({ name: "NodeParent", sourceType: "Node", targetType: "Node", cardinality: "many-to-one" });
  r.upsertObject("Node", { id: "root", name: "root", load: 1 });
  r.upsertObject("Node", { id: "c1", name: "c1", load: 4 });
  r.upsertObject("Node", { id: "c2", name: "c2", load: 6 });
  r.linkObjects("NodeParent", "c1", "root");
  r.linkObjects("NodeParent", "c2", "root");
  r.registerMetric({ name: "total_load", expression: "SUM(Node.load)", governedBy: "ops", computation: { objectType: "Node", aggregation: "sum", property: "load" } });
  const res = r.computeMetric("total_load", { groupBy: ["NodeParent.name"] });
  assert.deepStrictEqual(res.groups.map((g) => [g.key["NodeParent.name"], g.value, g.count]), [["root", 10, 2], [null, 1, 1]]);
  r.close();
});

test("link dimension reflects unlink: object moves to the null group", () => {
  const r = world();
  assert.ok(r.unlinkObjects("AircraftAtStation", "a3", "s2"));
  const res = r.computeMetric("avg_battery", { groupBy: ["AircraftAtStation.region"] });
  const south = res.groups.find((g) => g.key["AircraftAtStation.region"] === "south");
  assert.strictEqual(south, undefined);
  const nul = res.groups.find((g) => g.key["AircraftAtStation.region"] === null);
  assert.strictEqual(nul?.count, 2);
  assert.strictEqual(nul?.value, 45);
});

test("link dimension with unknown property is rejected", () => {
  const r = world();
  assert.throws(() => r.computeMetric("avg_battery", { groupBy: ["AircraftAtStation.nope"] }), OntologyValidationError);
});
