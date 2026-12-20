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
  // Lineage endpoints of kind object: must name a registered object type.
  registry.registerObjectType({
    name: "Aircraft",
    primaryKey: "id",
    properties: { id: { name: "id", type: "string", required: true } },
    schemaVersion: 1,
    metadata: {},
    deprecation: { deprecated: false },
  });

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
});
