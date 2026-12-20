import test from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntologyRegistry, OntologyValidationError, validateObjectValues } from "../src/ontology.ts";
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
    tags: { name: "tags", type: "array", required: false },
  },
  schemaVersion: 1,
  metadata: {},
  deprecation: { deprecated: false },
};

function seeded(path = ":memory:") {
  const r = new OntologyRegistry(path);
  r.registerObjectType(station);
  r.registerObjectType(aircraft);
  r.registerLinkType({ name: "station_aircraft", sourceType: "Station", targetType: "Aircraft", cardinality: "one-to-many" });
  r.registerLinkType({ name: "station_twin", sourceType: "Station", targetType: "Station", cardinality: "one-to-one" });
  r.registerLinkType({ name: "aircraft_home", sourceType: "Aircraft", targetType: "Station", cardinality: "many-to-one" });
  r.registerLinkType({ name: "aircraft_peer", sourceType: "Aircraft", targetType: "Aircraft", cardinality: "many-to-many" });
  return r;
}

test("object writes are validated against the registered type", () => {
  const r = seeded();
  assert.strictEqual(r.upsertObject("Station", { id: "s1", name: "North" }), "s1");
  assert.deepStrictEqual(r.getObject("Station", "s1"), { id: "s1", name: "North" });
  r.upsertObject("Station", { id: "s1", name: "North-2", online: true });
  assert.deepStrictEqual(r.getObject("Station", "s1"), { id: "s1", name: "North-2", online: true });

  assert.throws(() => r.upsertObject("Station", { id: "s2" }), /name is required/);
  assert.throws(() => r.upsertObject("Station", { id: "s2", name: 5 }), /name must be string/);
  assert.throws(() => r.upsertObject("Station", { id: "s2", name: "x", rogue: 1 }), /rogue is not a property of Station/);
  assert.throws(() => r.upsertObject("Aircraft", { id: "a1", battery: Number.NaN }), /battery must be number/);
  assert.throws(() => r.upsertObject("Aircraft", { id: "a1", battery: 1, tags: "x" }), /tags must be array/);
  assert.throws(() => r.upsertObject("Ghost", { id: "g" }), OntologyValidationError);
  assert.strictEqual(r.getObject("Station", "s2"), undefined);

  assert.deepStrictEqual(validateObjectValues(station, { id: "", name: "x" }), ["primary key id must not be empty"]);
});

test("writes to a deprecated object type are refused", () => {
  const r = seeded();
  r.registerObjectType({ ...station, schemaVersion: 2, deprecation: { deprecated: true, message: "use Hive" } });
  assert.throws(() => r.upsertObject("Station", { id: "s1", name: "x" }), /deprecated \(use Hive\)/);
});

test("link instances enforce cardinality and endpoint existence", () => {
  const r = seeded();
  r.upsertObject("Station", { id: "s1", name: "A" });
  r.upsertObject("Station", { id: "s2", name: "B" });
  r.upsertObject("Station", { id: "s3", name: "C" });
  r.upsertObject("Aircraft", { id: "a1", battery: 90 });
  r.upsertObject("Aircraft", { id: "a2", battery: 50 });

  // one-to-many: a station may have many aircraft, an aircraft only one station
  r.linkObjects("station_aircraft", "s1", "a1");
  r.linkObjects("station_aircraft", "s1", "a2");
  r.linkObjects("station_aircraft", "s1", "a2"); // idempotent
  assert.throws(() => r.linkObjects("station_aircraft", "s2", "a1"), /one-to-many: Aircraft a1 is already linked from Station s1/);

  // many-to-one: an aircraft has one home
  r.linkObjects("aircraft_home", "a1", "s1");
  r.linkObjects("aircraft_home", "a2", "s1");
  assert.throws(() => r.linkObjects("aircraft_home", "a1", "s2"), /many-to-one: Aircraft a1 is already linked to Station s1/);

  // one-to-one in both directions
  r.linkObjects("station_twin", "s1", "s2");
  assert.throws(() => r.linkObjects("station_twin", "s1", "s3"), /already linked to/);
  assert.throws(() => r.linkObjects("station_twin", "s3", "s2"), /already linked from/);

  // many-to-many
  r.linkObjects("aircraft_peer", "a1", "a2");
  r.linkObjects("aircraft_peer", "a2", "a1");

  assert.throws(() => r.linkObjects("station_aircraft", "s1", "nope"), /Aircraft nope not found/);
  assert.throws(() => r.linkObjects("station_aircraft", "nope", "a1"), /Station nope not found/);
  assert.throws(() => r.linkObjects("no_such_link", "s1", "a1"), /Link type no_such_link not found/);

  assert.strictEqual(r.unlinkObjects("station_aircraft", "s1", "a1"), true);
  assert.strictEqual(r.unlinkObjects("station_aircraft", "s1", "a1"), false);
  r.linkObjects("station_aircraft", "s2", "a1");
});

test("neighbours follow links by direction and link name", () => {
  const r = seeded();
  r.upsertObject("Station", { id: "s1", name: "A" });
  r.upsertObject("Aircraft", { id: "a1", battery: 90 });
  r.upsertObject("Aircraft", { id: "a2", battery: 50 });
  r.linkObjects("station_aircraft", "s1", "a1");
  r.linkObjects("station_aircraft", "s1", "a2");
  r.linkObjects("aircraft_home", "a1", "s1");
  r.linkObjects("aircraft_peer", "a1", "a2");

  assert.deepStrictEqual(r.getNeighbors("Station", "s1", { direction: "out" }), [
    { link: "station_aircraft", direction: "out", objectType: "Aircraft", id: "a1" },
    { link: "station_aircraft", direction: "out", objectType: "Aircraft", id: "a2" },
  ]);
  assert.deepStrictEqual(r.getNeighbors("Station", "s1", { direction: "in" }), [
    { link: "aircraft_home", direction: "in", objectType: "Aircraft", id: "a1" },
  ]);
  assert.deepStrictEqual(r.getNeighbors("Aircraft", "a2", { link: "aircraft_peer" }), [
    { link: "aircraft_peer", direction: "in", objectType: "Aircraft", id: "a1" },
  ]);
  assert.strictEqual(r.getNeighbors("Aircraft", "a1").length, 3);
});

test("objects and links survive closing and reopening a file-backed registry", () => {
  const dir = mkdtempSync(join(tmpdir(), "ontology-"));
  try {
    const path = join(dir, "ontology.db");
    const r1 = seeded(path);
    r1.upsertObject("Station", { id: "s1", name: "A" });
    r1.upsertObject("Aircraft", { id: "a1", battery: 77, tags: ["survey"] });
    r1.linkObjects("station_aircraft", "s1", "a1");
    r1.close();

    const r2 = new OntologyRegistry(path);
    assert.strictEqual(r2.getObjectType("Aircraft")?.properties.battery.type, "number");
    assert.deepStrictEqual(r2.getObject("Aircraft", "a1"), { id: "a1", battery: 77, tags: ["survey"] });
    assert.deepStrictEqual(r2.getNeighbors("Aircraft", "a1"), [
      { link: "station_aircraft", direction: "in", objectType: "Station", id: "s1" },
    ]);
    r2.linkObjects("station_aircraft", "s1", "a1"); // existing link is still known: idempotent, no cardinality error
    assert.throws(() => r2.upsertObject("Aircraft", { id: "a1", battery: "x" }), /battery must be number/);
    r2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("re-registering a link type cannot orphan or violate existing link instances", () => {
  const r = seeded();
  r.upsertObject("Station", { id: "s1", name: "A" });
  r.upsertObject("Aircraft", { id: "a1", battery: 90 });
  r.upsertObject("Aircraft", { id: "a2", battery: 50 });
  r.linkObjects("station_aircraft", "s1", "a1");
  r.linkObjects("station_aircraft", "s1", "a2");

  assert.throws(
    () => r.registerLinkType({ name: "station_aircraft", sourceType: "Aircraft", targetType: "Station", cardinality: "one-to-many" }),
    OntologyValidationError,
  );
  // s1 has two targets, so many-to-one / one-to-one would be violated
  assert.throws(
    () => r.registerLinkType({ name: "station_aircraft", sourceType: "Station", targetType: "Aircraft", cardinality: "one-to-one" }),
    OntologyValidationError,
  );
  // compatible relaxation and description update still work
  r.registerLinkType({ name: "station_aircraft", sourceType: "Station", targetType: "Aircraft", cardinality: "many-to-many", description: "ok" });
  assert.equal(r.getLinkType("station_aircraft")?.cardinality, "many-to-many");
});

test("a schema version bump cannot invalidate existing object instances", () => {
  const r = seeded();
  r.upsertObject("Station", { id: "s1", name: "A", online: true });
  const v2 = (properties: ObjectType["properties"], primaryKey = "id"): ObjectType => ({ ...station, schemaVersion: 2, primaryKey, properties });
  // dropping a property that instances hold is refused
  assert.throws(() => r.registerObjectType(v2({ id: station.properties.id, name: station.properties.name })), OntologyValidationError);
  // adding a new required property is refused
  assert.throws(() => r.registerObjectType(v2({ ...station.properties, zone: { name: "zone", type: "string", required: true } })), OntologyValidationError);
  assert.equal(r.getObjectType("Station")?.schemaVersion, 1);
  // a compatible additive change succeeds
  r.registerObjectType(v2({ ...station.properties, zone: { name: "zone", type: "string", required: false } }));
  assert.equal(r.getObjectType("Station")?.schemaVersion, 2);
});

test("linkObjects refuses new links once an endpoint type is deprecated", () => {
  const r = seeded();
  r.upsertObject("Station", { id: "s1", name: "North" });
  r.upsertObject("Aircraft", { id: "a1", battery: 90 });
  r.registerObjectType({ ...aircraft, schemaVersion: 2, deprecation: { deprecated: true, message: "retired" } });
  assert.throws(() => r.linkObjects("station_aircraft", "s1", "a1"), /Object type Aircraft is deprecated/);
});

test("registerLinkType refuses new link types on deprecated object types but allows description edits", () => {
  const r = seeded();
  r.registerObjectType({ ...aircraft, schemaVersion: 2, deprecation: { deprecated: true, message: "retired" } });
  assert.throws(
    () => r.registerLinkType({ name: "station_fleet", sourceType: "Station", targetType: "Aircraft", cardinality: "one-to-many" }),
    /deprecated object type Aircraft/,
  );
  r.registerLinkType({ name: "station_aircraft", sourceType: "Station", targetType: "Aircraft", cardinality: "one-to-many", description: "edited" });
});

test("registerObjectType refuses a primary key that is not a declared property", () => {
  const r = new OntologyRegistry();
  assert.throws(
    () => r.registerObjectType({ ...station, name: "Broken", primaryKey: "missing" }),
    OntologyValidationError,
  );
  assert.equal(r.getObjectType("Broken"), undefined);
  r.close();
});

test("object and link ids must be strings", () => {
  const r = new OntologyRegistry();
  assert.throws(() => r.getObject("Station", {} as unknown as string), OntologyValidationError);
  assert.throws(() => r.getObject("Station", undefined as unknown as string), /id must be a string/);
  assert.throws(() => r.linkObjects("x", 1 as unknown as string, "b"), /must be strings/);
  assert.throws(() => r.unlinkObjects("x", "a", null as unknown as string), /must be strings/);
});

test("getNeighbors refuses non-string ids", () => {
  const r = new OntologyRegistry();
  assert.throws(() => r.getNeighbors("Station", 5 as unknown as string), /id must be a string/);
  r.close();
});

test("unlinkObjects refuses unknown link type", () => {
  const r = new OntologyRegistry();
  assert.throws(() => r.unlinkObjects("nope", "a", "b"), /Link type nope not found/);
  r.close();
});

test("getImpactAnalysis refuses non-string node", () => {
  const r = new OntologyRegistry();
  assert.throws(() => r.getImpactAnalysis(5 as unknown as string), /lineage node must be a string/);
  r.close();
});

test("searchObjects, computeMetric and traverse refuse non-object options", () => {
  const r = new OntologyRegistry();
  assert.throws(() => r.searchObjects("Station", null as unknown as object), /options must be an object/);
  assert.throws(() => r.computeMetric("m", null as unknown as object), /options must be an object/);
  assert.throws(() => r.traverse("Station", "s1", null as unknown as object), /options must be an object/);
  assert.throws(() => r.getNeighbors("Station", "s1", null as unknown as object), /options must be an object/);
  r.close();
});
