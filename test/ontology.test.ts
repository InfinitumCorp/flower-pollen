import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry } from "../src/ontology.ts";
import type { ObjectType, LinkType, MetricDefinition, LineageEdge, ActionType } from "../src/ontology.ts";

test("OntologyRegistry: object type registration, validation and version bumping", () => {
  const registry = new OntologyRegistry();

  const aircraftType: ObjectType = {
    name: "Aircraft",
    primaryKey: "id",
    properties: {
      id: { name: "id", type: "string", required: true },
      model: { name: "model", type: "string", required: true },
      battery: { name: "battery", type: "number", required: true },
    },
    schemaVersion: 1,
    metadata: { owner: "fleet-team" },
    deprecation: { deprecated: false },
  };

  registry.registerObjectType(aircraftType);
  assert.strictEqual(registry.getObjectType("Aircraft")?.schemaVersion, 1);

  // Version bump success
  const aircraftV2: ObjectType = {
    ...aircraftType,
    schemaVersion: 2,
  };
  registry.registerObjectType(aircraftV2);
  assert.strictEqual(registry.getObjectType("Aircraft")?.schemaVersion, 2);

  // Version regression should fail
  assert.throws(() => {
    registry.registerObjectType(aircraftType);
  }, /Schema version for Aircraft must be greater than existing version 2/);
});

test("OntologyRegistry: refuses primary key change once instances exist", () => {
  const registry = new OntologyRegistry();
  const type: ObjectType = {
    name: "Aircraft",
    primaryKey: "id",
    properties: {
      id: { name: "id", type: "string", required: true },
      tail: { name: "tail", type: "string", required: true },
    },
    schemaVersion: 1,
    metadata: {},
    deprecation: { deprecated: false },
  };
  registry.registerObjectType(type);
  registry.registerObjectType({ ...type, primaryKey: "tail", schemaVersion: 2 });
  registry.registerObjectType({ ...type, schemaVersion: 3 });
  registry.upsertObject("Aircraft", { id: "a1", tail: "T1" });
  assert.throws(() => registry.registerObjectType({ ...type, primaryKey: "tail", schemaVersion: 4 }), /primary key cannot change/);
  assert.strictEqual(registry.getObjectType("Aircraft")?.primaryKey, "id");
});

test("OntologyRegistry: refuses schema bumps that would break a governed metric", () => {
  const registry = new OntologyRegistry();
  const type = {
    name: "Aircraft",
    primaryKey: "id",
    properties: {
      id: { name: "id", type: "string" as const, required: true },
      hours: { name: "hours", type: "number" as const, required: false },
    },
    schemaVersion: 1,
    metadata: {},
    deprecation: { deprecated: false },
  };
  registry.registerObjectType(type);
  registry.registerMetric({ name: "total_hours", expression: "sum(hours)", governedBy: "ops", computation: { objectType: "Aircraft", aggregation: "sum", property: "hours" } });
  assert.throws(() => registry.registerObjectType({ ...type, properties: { id: type.properties.id }, schemaVersion: 2 }), /would break governed metric total_hours/);
  assert.strictEqual(registry.getObjectType("Aircraft")?.schemaVersion, 1);
  registry.registerObjectType({ ...type, schemaVersion: 2 });
});

test("OntologyRegistry: link types, cardinality and validation", () => {
  const registry = new OntologyRegistry();

  registry.registerObjectType({
    name: "Aircraft",
    primaryKey: "id",
    properties: { id: { name: "id", type: "string", required: true } },
    schemaVersion: 1,
    metadata: {},
    deprecation: { deprecated: false },
  });

  registry.registerObjectType({
    name: "Station",
    primaryKey: "stationId",
    properties: { stationId: { name: "stationId", type: "string", required: true } },
    schemaVersion: 1,
    metadata: {},
    deprecation: { deprecated: false },
  });

  const link: LinkType = {
    name: "station_aircraft",
    sourceType: "Station",
    targetType: "Aircraft",
    cardinality: "one-to-many",
    description: "Station controls multiple aircraft",
  };

  registry.registerLinkType(link);
  assert.deepStrictEqual(registry.getLinkType("station_aircraft"), link);

  // Missing target type should fail
  const invalidLink: LinkType = {
    name: "invalid_link",
    sourceType: "Station",
    targetType: "NonExistent",
    cardinality: "one-to-one",
  };

  assert.throws(() => {
    registry.registerLinkType(invalidLink);
  }, /Target object type NonExistent not found in registry/);
});

test("OntologyRegistry: governed metrics, lineage and impact analysis", () => {
  const registry = new OntologyRegistry();

  const metric: MetricDefinition = {
    name: "FleetAverageBattery",
    expression: "AVG(Aircraft.battery)",
    governedBy: "FleetAnalyticsTeam",
    description: "Average battery level across all active aircraft",
  };

  registry.registerMetric(metric);
  assert.deepStrictEqual(registry.getMetric("FleetAverageBattery"), metric);

  const edge1: LineageEdge = {
    source: "table:raw_telemetry",
    target: "object:Aircraft",
    transformation: "IngestPipeline",
    timestamp: new Date().toISOString(),
  };

  const edge2: LineageEdge = {
    source: "object:Aircraft",
    target: "metric:FleetAverageBattery",
    transformation: "AggregationEngine",
    timestamp: new Date().toISOString(),
  };

  registry.addLineageEdge(edge1);
  registry.addLineageEdge(edge2);

  const impact = registry.getImpactAnalysis("table:raw_telemetry");
  assert.deepStrictEqual(impact.sort(), ["object:Aircraft", "metric:FleetAverageBattery"].sort());
});

test("OntologyRegistry: action types and validation", () => {
  const registry = new OntologyRegistry();

  registry.registerObjectType({
    name: "Aircraft",
    primaryKey: "id",
    properties: { id: { name: "id", type: "string", required: true } },
    schemaVersion: 1,
    metadata: {},
    deprecation: { deprecated: false },
  });

  const action: ActionType = {
    name: "RecallAircraft",
    targetObjectType: "Aircraft",
    parameters: {
      reason: { name: "reason", type: "string", required: true },
    },
    preconditions: ["Aircraft.status == 'IN_FLIGHT'"],
    policyCheck: "commander-role-required",
  };

  registry.registerActionType(action);
  assert.deepStrictEqual(registry.getActionType("RecallAircraft"), action);

  assert.throws(() => {
    registry.registerActionType({
      ...action,
      targetObjectType: "UnknownObject",
    });
  }, /Target object type UnknownObject not found in registry/);

  const { policyCheck: _drop, ...unguarded } = action;
  assert.throws(() => registry.registerActionType(unguarded), /would remove the guard/);
  assert.strictEqual(registry.getActionType("RecallAircraft")?.policyCheck, "commander-role-required");
});

test("registerActionType refuses to target a deprecated object type", () => {
  const registry = new OntologyRegistry();
  registry.registerObjectType({
    name: "Legacy",
    primaryKey: "id",
    properties: { id: { name: "id", type: "string", required: true } },
    schemaVersion: 1,
    metadata: {},
    deprecation: { deprecated: true, message: "use Modern" },
  });
  assert.throws(
    () => registry.registerActionType({ name: "TouchLegacy", targetObjectType: "Legacy", parameters: {}, preconditions: [] }),
    /deprecated object type Legacy/,
  );
  assert.strictEqual(registry.getActionType("TouchLegacy"), undefined);
});

test("OntologyRegistry: impact analysis terminates on cyclic lineage", () => {
  const registry = new OntologyRegistry();
  const ts = new Date().toISOString();
  registry.addLineageEdge({ source: "a", target: "a", transformation: "self", timestamp: ts });
  registry.addLineageEdge({ source: "a", target: "b", transformation: "t", timestamp: ts });
  registry.addLineageEdge({ source: "b", target: "a", transformation: "t", timestamp: ts });
  assert.deepStrictEqual(registry.getImpactAnalysis("a"), ["b"]);
});

test("OntologyRegistry: lineage edges with unparseable timestamps are refused", () => {
  const registry = new OntologyRegistry();
  assert.throws(() => registry.addLineageEdge({ source: "a", target: "b", transformation: "t", timestamp: "not-a-date" }));
  assert.deepEqual(registry.getImpactAnalysis("a"), []);
});

test("OntologyRegistry: re-adding an identical lineage edge is idempotent", () => {
  const registry = new OntologyRegistry();
  const edge = { source: "a", target: "b", transformation: "t", timestamp: new Date().toISOString() };
  registry.addLineageEdge(edge);
  registry.addLineageEdge(edge);
  const rows = (registry as any).db.prepare("SELECT COUNT(*) AS n FROM ontology_lineage").get() as { n: number };
  assert.equal(rows.n, 1);
});

test("OntologyRegistry: refuses primary keys that cannot hold a string or number", () => {
  const registry = new OntologyRegistry();
  for (const type of ["boolean", "object", "array"] as const) {
    assert.throws(() => registry.registerObjectType({
      name: "Bad",
      primaryKey: "id",
      properties: { id: { name: "id", type, required: true } },
      schemaVersion: 1,
      metadata: {},
      deprecation: { deprecated: false },
    }), /must be a string or number property/);
  }
  assert.strictEqual(registry.getObjectType("Bad"), undefined);
});
