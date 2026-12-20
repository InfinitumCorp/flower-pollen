import test from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { OntologyRegistry, OntologyValidationError, MAX_LINEAGE_DEPTH } from "../src/ontology.ts";
import type { ObjectType } from "../src/ontology.ts";

const aircraft: ObjectType = {
  name: "Aircraft",
  primaryKey: "id",
  properties: {
    id: { name: "id", type: "string", required: true },
    battery: { name: "battery", type: "number", required: true },
    status: { name: "status", type: "string", required: true },
    note: { name: "note", type: "string", required: false },
  },
  schemaVersion: 1,
  metadata: {},
  deprecation: { deprecated: false },
};

const T = "2026-12-20T15:00:00.000Z";

function setup(path = ":memory:") {
  const r = new OntologyRegistry(path);
  r.registerObjectType(aircraft);
  // raw table columns -> object fields -> downstream consumers
  r.addLineageEdge({ source: "table:raw_telemetry", sourceColumn: "batt_pct", target: "object:Aircraft", targetColumn: "battery", transformation: "IngestPipeline", timestamp: T });
  r.addLineageEdge({ source: "table:raw_telemetry", sourceColumn: "state", target: "object:Aircraft", targetColumn: "status", transformation: "IngestPipeline", timestamp: T });
  r.addLineageEdge({ source: "object:Aircraft", sourceColumn: "status", target: "agent:dispatch-bot", transformation: "reads", timestamp: T });
  r.addLineageEdge({ source: "object:Aircraft", target: "dashboard:fleet", transformation: "renders", timestamp: T });
  return r;
}

const nodes = (hits: { node: string; column?: string }[]) => hits.map((h) => (h.column ? `${h.node}.${h.column}` : h.node)).sort();

test("lineage: edges are validated against the registry", () => {
  const r = setup();
  const bad = (edge: Record<string, string>, re: RegExp) =>
    assert.throws(() => r.addLineageEdge({ transformation: "x", timestamp: T, source: "table:a", target: "table:b", ...edge }), (e: unknown) => e instanceof OntologyValidationError && re.test(JSON.stringify({ m: (e as Error).message, p: (e as OntologyValidationError).problems })));
  bad({ target: "object:Ghost" }, /object type Ghost not found/);
  bad({ target: "object:Aircraft", targetColumn: "ghost" }, /column ghost is not a property of Aircraft/);
  bad({ target: "metric:nope" }, /metric nope not found/);
  bad({ source: "nokind" }, /must look like kind:name/);
  bad({ timestamp: "yesterday-ish" }, /is not a date/);
  bad({ target: "table:a" }, /cannot point at itself/);
  // a stored edge is listed with its columns and an audit time
  const stored = r.listLineage({ includeDerived: false });
  assert.strictEqual(stored.length, 4);
  assert.strictEqual(stored[0].sourceColumn, "batt_pct");
  assert.strictEqual(stored[0].targetColumn, "battery");
  assert.ok(stored[0].recordedAt && !Number.isNaN(Date.parse(stored[0].recordedAt)));
  assert.strictEqual(r.listLineage({ node: "agent:dispatch-bot" }).length, 1);
});

test("lineage: field-level impact only follows edges that read the field", () => {
  const r = setup();
  r.registerMetric({ name: "fleet_avg_battery", expression: "AVG(Aircraft.battery)", governedBy: "FleetOps", computation: { objectType: "Aircraft", aggregation: "avg", property: "battery", where: [{ property: "status", op: "ne", value: "RETIRED" }] } });
  r.addLineageEdge({ source: "metric:fleet_avg_battery", target: "report:weekly", transformation: "publish", timestamp: T });

  // batt_pct -> Aircraft.battery -> metric (derived) -> weekly report; whole-object edge -> dashboard
  assert.deepStrictEqual(nodes(r.analyzeImpact("table:raw_telemetry", { column: "batt_pct" })), ["dashboard:fleet", "metric:fleet_avg_battery", "object:Aircraft.battery", "report:weekly"]);
  // status feeds the agent and (as a governed filter) the metric too
  assert.deepStrictEqual(nodes(r.analyzeImpact("object:Aircraft", { column: "status" })), ["agent:dispatch-bot", "dashboard:fleet", "metric:fleet_avg_battery", "report:weekly"]);
  // note is read by nothing but the whole-object dashboard
  assert.deepStrictEqual(nodes(r.analyzeImpact("object:Aircraft", { column: "note" })), ["dashboard:fleet"]);

  const hits = r.analyzeImpact("table:raw_telemetry", { column: "batt_pct" });
  const report = hits.find((h) => h.node === "report:weekly")!;
  assert.strictEqual(report.depth, 3);
  assert.strictEqual(report.via.transformation, "publish");
  const metric = hits.find((h) => h.node === "metric:fleet_avg_battery")!;
  assert.strictEqual(metric.via.derived, true);
  assert.strictEqual(metric.via.transformation, "metric:avg@v1");

  // derived edges can be left out; depth limits are enforced
  assert.deepStrictEqual(nodes(r.analyzeImpact("object:Aircraft", { column: "battery", includeDerived: false })), ["dashboard:fleet"]);
  assert.deepStrictEqual(nodes(r.analyzeImpact("table:raw_telemetry", { column: "batt_pct", maxDepth: 1 })), ["object:Aircraft.battery"]);
  assert.throws(() => r.analyzeImpact("object:Aircraft", { maxDepth: MAX_LINEAGE_DEPTH + 1 }), OntologyValidationError);
  assert.throws(() => r.analyzeImpact("object:Aircraft", { maxDepth: 0 }), OntologyValidationError);
});

test("lineage: upstream trace includes sources and actions that write the field", () => {
  const r = setup();
  r.registerActionType({
    name: "AnnotateAircraft",
    targetObjectType: "Aircraft",
    parameters: { text: { name: "text", type: "string", required: true } },
    preconditions: [],
    kind: "update",
    edits: { note: "text" },
  });
  assert.deepStrictEqual(nodes(r.traceUpstream("object:Aircraft", { column: "battery" })), ["table:raw_telemetry.batt_pct"]);
  assert.deepStrictEqual(nodes(r.traceUpstream("object:Aircraft", { column: "note" })), ["action:AnnotateAircraft.text"]);
  assert.deepStrictEqual(nodes(r.traceUpstream("agent:dispatch-bot")), ["object:Aircraft.status", "table:raw_telemetry.state"]);
  // whole-object upstream of the dashboard reaches every source column and the action
  assert.deepStrictEqual(nodes(r.traceUpstream("dashboard:fleet")), ["action:AnnotateAircraft.text", "object:Aircraft", "table:raw_telemetry.batt_pct", "table:raw_telemetry.state"]);
});

test("lineage: cycles terminate and legacy getImpactAnalysis still returns node names", () => {
  const r = setup();
  r.addLineageEdge({ source: "dashboard:fleet", target: "table:raw_telemetry", transformation: "feedback", timestamp: T });
  const impact = r.getImpactAnalysis("table:raw_telemetry");
  assert.deepStrictEqual(impact.sort(), ["agent:dispatch-bot", "dashboard:fleet", "object:Aircraft"]);
});

test("lineage: column-level edges persist and legacy lineage tables are migrated", () => {
  const dir = mkdtempSync(join(tmpdir(), "onto-lineage-"));
  try {
    const file = join(dir, "o.db");
    setup(file).close();
    const reopened = new OntologyRegistry(file);
    assert.deepStrictEqual(nodes(reopened.analyzeImpact("table:raw_telemetry", { column: "state" })), ["agent:dispatch-bot", "dashboard:fleet", "object:Aircraft.status"]);
    reopened.close();

    const legacy = join(dir, "legacy.db");
    const db = new DatabaseSync(legacy);
    db.exec("CREATE TABLE ontology_lineage (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, target TEXT NOT NULL, transformation TEXT NOT NULL, timestamp TEXT NOT NULL)");
    db.prepare("INSERT INTO ontology_lineage (source, target, transformation, timestamp) VALUES (?, ?, ?, ?)").run("table:a", "table:b", "copy", T);
    db.close();
    const migrated = new OntologyRegistry(legacy);
    const [edge] = migrated.listLineage();
    assert.deepStrictEqual(edge, { id: 1, source: "table:a", target: "table:b", transformation: "copy", timestamp: T });
    migrated.addLineageEdge({ source: "table:b", sourceColumn: "x", target: "table:c", transformation: "copy", timestamp: T });
    assert.deepStrictEqual(nodes(migrated.analyzeImpact("table:a")), ["table:b", "table:c"]);
    migrated.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
