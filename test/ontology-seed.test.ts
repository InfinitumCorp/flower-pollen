import test from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, run, type DB } from "../src/db.ts";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";
import {
  ACTIONS, LINK_TYPES, METRICS, OBJECT_TYPES, SEED_TIMESTAMP, projectProductData, seedOntology, seedLineage,
} from "../src/ontology-seed.ts";
import { ontologyToolDescriptors } from "../src/ontology-tools.ts";

/** A small but complete slice of the product tables. */
function productDb(): DB {
  const db = openDb(":memory:");
  const t = "2026-12-20T10:00:00.000Z";
  run(db, `INSERT INTO stations (id, callsign, kind, lat, lon, bay_count, status, firmware, last_seen_at, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`, "st1", "FLOWER-1", "fixed", 55.75, 37.62, 4, "online", "1.4.0", t, t);
  run(db, `INSERT INTO stations (id, callsign, kind, lat, lon, bay_count, status, firmware, last_seen_at, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`, "st2", "FLOWER-2", "portable", 55.8, 37.7, 2, "degraded", "1.4.0", t, t);
  run(db, `INSERT INTO missions (id, name, status, station_id, area, no_go, min_alt_m, max_alt_m, max_duration_s,
           cell_size_m, h3_res, requested_aircraft, created_by, approved_by, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    "m1", "Survey A", "active", "st1", "[]", "[]", 20, 120, 3600, 100, 8, 2, "commander:alice", "commander:bob", t);
  run(db, `INSERT INTO missions (id, name, status, station_id, area, no_go, min_alt_m, max_alt_m, max_duration_s,
           cell_size_m, h3_res, requested_aircraft, created_by, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    "m2", "Survey B", "draft", "st2", "[]", "[]", 20, 120, 3600, 100, 8, 1, "commander:alice", t);
  run(db, `INSERT INTO aircraft (id, serial, station_id, bay, state, battery_pct, cycle_count, health_pct, firmware,
           mission_id, last_seen_at, created_at, quarantined)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, "a1", "PL-001", "st1", 0, "airborne", 82, 12, 97, "2.0.1", "m1", t, t, 0);
  run(db, `INSERT INTO aircraft (id, serial, station_id, bay, state, battery_pct, cycle_count, health_pct, firmware,
           mission_id, last_seen_at, created_at, quarantined)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, "a2", "PL-002", "st1", 1, "docked", 55, 40, 88, "2.0.1", null, t, t, 1);
  run(db, `INSERT INTO aircraft (id, serial, station_id, bay, state, battery_pct, cycle_count, health_pct, firmware,
           mission_id, last_seen_at, created_at, quarantined)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, "a3", "PL-003", "st2", 0, "lost", 10, 99, 40, "1.9.0", null, t, t, 0);
  run(db, `INSERT INTO mission_cells (mission_id, cell_id, h3, lon, lat, status, aircraft_id) VALUES (?,?,?,?,?,?,?)`,
    "m1", 0, "883da1", 37.62, 55.75, "covered", "a1");
  run(db, `INSERT INTO mission_cells (mission_id, cell_id, h3, lon, lat, status, aircraft_id) VALUES (?,?,?,?,?,?,?)`,
    "m1", 1, "883da2", 37.63, 55.75, "assigned", "a1");
  run(db, `INSERT INTO mission_cells (mission_id, cell_id, h3, lon, lat, status, aircraft_id) VALUES (?,?,?,?,?,?,?)`,
    "m1", 2, "883da3", 37.64, 55.75, "unassigned", null);
  run(db, `INSERT INTO alerts (kind, severity, aircraft_id, mission_id, station_id, detail, created_at)
           VALUES (?,?,?,?,?,?,?)`, "low_battery", "critical", "a1", "m1", "st1", "battery below return threshold", t);
  run(db, `INSERT INTO alerts (kind, severity, aircraft_id, mission_id, station_id, detail, created_at, acknowledged_by, acknowledged_at)
           VALUES (?,?,?,?,?,?,?,?,?)`, "station_stale", "warning", null, null, "st2", "no heartbeat", t, "operator:sam", t);
  run(db, `INSERT INTO survey_tasks (id, external_id, source, kind, mission_id, station_id, note, created_by, created_at)
           VALUES (?,?,?,?,?,?,?,?,?)`, "task1", "ARGUS-7", "argus", "survey", "m2", "st2", "priority", "commander:alice", t);
  run(db, `INSERT INTO captures (id, aircraft_id, station_id, mission_id, uri, sha256, bytes, created_at)
           VALUES (?,?,?,?,?,?,?,?)`, "cap1", "a1", "st1", "m1", "cumulus://c/1", "ab".repeat(32), 2048, t);
  run(db, `INSERT INTO occupancy_maps (id, name, mission_id, station_id, origin_lat, origin_lon, origin_alt_m, resolution_m, created_at)
           VALUES (?,?,?,?,?,?,?,?,?)`, "map1", "Survey A map", "m1", "st1", 55.75, 37.62, 0, 0.5, t);
  return db;
}

function seeded(db = productDb()) {
  const registry = new OntologyRegistry(":memory:");
  const seed = seedOntology(registry);
  const projection = projectProductData(db, registry);
  return { db, registry, seed, projection };
}

test("seed: registers the product domain and is idempotent", () => {
  const registry = new OntologyRegistry(":memory:");
  const first = seedOntology(registry);
  assert.strictEqual(first.objectTypes, OBJECT_TYPES.length);
  assert.strictEqual(first.linkTypes, LINK_TYPES.length);
  assert.strictEqual(first.metrics, METRICS.length);
  assert.strictEqual(first.actions, ACTIONS.length);
  assert.ok(first.lineageEdges > 0);

  const names = registry.listObjectTypes().map((t) => t.name);
  for (const n of ["Station", "Aircraft", "Mission", "MissionCell", "Alert", "SurveyTask", "FirmwareRelease", "Capture", "OccupancyMap"]) {
    assert.ok(names.includes(n), `missing object type ${n}`);
  }
  // Every object type points at the product table it mirrors.
  for (const t of registry.listObjectTypes()) assert.ok(t.metadata.table, `${t.name} has no source table`);
  assert.strictEqual(registry.getLinkType("StationHostsAircraft")?.cardinality, "one-to-many");
  assert.strictEqual(registry.getLinkType("AlertAboutAircraft")?.cardinality, "many-to-one");
  assert.strictEqual(registry.getLinkType("SurveyTaskRequestsMission")?.cardinality, "one-to-one");
  assert.ok(registry.getMetric("aircraft_total")?.computation);
  assert.ok(registry.getActionType("AcknowledgeAlert")?.policy?.roles?.includes("agent"));

  // Second run adds nothing and throws nothing.
  const lineageBefore = registry.listLineage({ includeDerived: false }).length;
  const second = seedOntology(registry);
  assert.strictEqual(second.lineageEdges, 0);
  assert.strictEqual(registry.listLineage({ includeDerived: false }).length, lineageBefore);
  assert.strictEqual(registry.listObjectTypes().length, OBJECT_TYPES.length);
  assert.strictEqual(registry.listMetrics().length, METRICS.length);
  assert.strictEqual(registry.listActionTypes().length, ACTIONS.length);
});

test("seed: product rows project into typed objects and link instances, and re-projection syncs links", () => {
  const { db, registry, projection } = seeded();
  assert.strictEqual(projection.objects, 2 + 3 + 2 + 3 + 2 + 1 + 1 + 1);
  assert.ok(projection.linksAdded > 0);

  const a1 = registry.getObject("Aircraft", "a1")!;
  assert.strictEqual(a1.serial, "PL-001");
  assert.strictEqual(a1.state, "airborne");
  assert.strictEqual(a1.batteryPct, 82);
  assert.strictEqual(a1.quarantined, false);
  assert.strictEqual(registry.getObject("Aircraft", "a2")!.quarantined, true);
  assert.strictEqual(registry.getObject("Alert", "1")!.severity, "critical");
  assert.strictEqual(registry.getObject("MissionCell", "m1:1")!.status, "assigned");
  assert.strictEqual(registry.getObject("MissionCell", "m1:1")!.cellIndex, 1);

  // Station st1 hosts a1 and a2; a1 flies m1; m1 contains three cells; alert 1 is about a1 and on m1.
  const neighbors = registry.getNeighbors("Station", "st1");
  assert.deepStrictEqual(neighbors.map((n) => `${n.link}:${n.objectType}:${n.id}`).sort(), [
    "MapAtStation:OccupancyMap:map1",
    "StationHostsAircraft:Aircraft:a1", "StationHostsAircraft:Aircraft:a2", "StationRunsMission:Mission:m1",
  ]);
  assert.strictEqual(registry.getNeighbors("Aircraft", "a1", { link: "MissionFliesAircraft", direction: "in" })[0].id, "m1");
  assert.strictEqual(registry.getNeighbors("MissionCell", "m1:1", { link: "AircraftCoversCell", direction: "in" })[0].id, "a1");
  assert.strictEqual(registry.getNeighbors("SurveyTask", "task1", { link: "SurveyTaskRequestsMission", direction: "out" })[0].id, "m2");
  // Multi-hop: st1 -> a1 -> m1:0 -> m1 (cycle-safe) and to alert 1.
  const reached = registry.traverse("Station", "st1", { maxDepth: 3 });
  const reachedIds = reached.map((r) => `${r.objectType}:${r.id}`);
  for (const id of ["Aircraft:a1", "Mission:m1", "MissionCell:m1:0", "Alert:1"]) assert.ok(reachedIds.includes(id), `missing ${id}`);

  // Product change: a1 leaves m1 and a2 moves to st2. Re-projection removes stale links instead of
  // tripping the one-to-many cardinality on MissionFliesAircraft / StationHostsAircraft.
  run(db, "UPDATE aircraft SET mission_id = NULL WHERE id = ?", "a1");
  run(db, "UPDATE aircraft SET station_id = ?, mission_id = ? WHERE id = ?", "st2", "m2", "a2");
  const again = projectProductData(db, registry);
  assert.strictEqual(again.linksRemoved, 2); // a1->m1 and st1->a2
  assert.strictEqual(again.linksAdded, 2); // m2->a2 and st2->a2
  assert.deepStrictEqual(registry.listLinkInstances("MissionFliesAircraft"), [{ sourceId: "m2", targetId: "a2" }]);
  assert.deepStrictEqual(registry.listLinkInstances("StationHostsAircraft").map((l) => `${l.sourceId}->${l.targetId}`).sort(), ["st1->a1", "st2->a2", "st2->a3"]);
  // A second run with no product change adds and removes nothing.
  const third = projectProductData(db, registry);
  assert.strictEqual(third.linksAdded, 0);
  assert.strictEqual(third.linksRemoved, 0);
});

test("seed: governed metrics compute over projected fleet data", () => {
  const { registry } = seeded();
  assert.strictEqual(registry.computeMetric("aircraft_total").groups[0].value, 3);
  assert.strictEqual(registry.computeMetric("aircraft_airborne").groups[0].value, 1);
  assert.strictEqual(registry.computeMetric("aircraft_quarantined").groups[0].value, 1);
  assert.strictEqual(registry.computeMetric("aircraft_avg_battery_pct").groups[0].value, (82 + 55 + 10) / 3);
  assert.strictEqual(registry.computeMetric("station_online").groups[0].value, 1);
  assert.strictEqual(registry.computeMetric("mission_active").groups[0].value, 1);
  assert.strictEqual(registry.computeMetric("mission_cells_covered").groups[0].value, 1);
  assert.strictEqual(registry.computeMetric("alerts_open").groups[0].value, 1);
  assert.strictEqual(registry.computeMetric("alerts_critical_open").groups[0].value, 1);
  assert.strictEqual(registry.computeMetric("capture_bytes_total").groups[0].value, 2048);

  // Group-by and narrowing filters: airborne aircraft per station, and caller filters can only narrow.
  const byStation = registry.computeMetric("aircraft_airborne", { groupBy: ["stationId"] });
  assert.deepStrictEqual(byStation.groups, [{ key: { stationId: "st1" }, value: 1, count: 1 }]);
  const narrowed = registry.computeMetric("aircraft_total", { where: [{ property: "state", op: "eq", value: "docked" }] });
  assert.strictEqual(narrowed.groups[0].value, 1);
  // The metric's governed filter still applies when a caller tries to widen it.
  const widen = registry.computeMetric("aircraft_airborne", { where: [{ property: "state", op: "eq", value: "docked" }] });
  assert.strictEqual(widen.groups[0].value, 0);
  // Search + orderBy over projected instances.
  const search = registry.searchObjects("Aircraft", { where: [{ property: "state", op: "ne", value: "lost" }], orderBy: { property: "batteryPct", direction: "desc" } });
  assert.deepStrictEqual(search.objects.map((o) => o.id), ["a1", "a2"]);
  assert.strictEqual(search.total, 2);
});

test("seed: lineage maps table columns to objects and objects to metrics and consumers", () => {
  const { registry } = seeded();
  const stored = registry.listLineage({ includeDerived: false });
  assert.ok(stored.some((e) => e.source === "table:aircraft" && e.sourceColumn === "battery_pct" && e.target === "object:Aircraft" && e.targetColumn === "batteryPct"));
  assert.ok(stored.every((e) => e.timestamp === SEED_TIMESTAMP && e.recordedAt));
  assert.strictEqual(stored.length, seedLineage().length);

  // Field impact: Aircraft.batteryPct feeds the governed average battery metric and the fleet feed.
  const hits = registry.analyzeImpact("object:Aircraft", { column: "batteryPct" });
  const nodes = hits.map((h) => h.node);
  assert.ok(nodes.includes("metric:aircraft_avg_battery_pct"));
  assert.ok(nodes.includes("report:odin-fleet-position"));

  // Table column -> object -> metric -> consumer, three hops.
  const fromTable = registry.analyzeImpact("table:aircraft", { column: "state" });
  assert.ok(fromTable.some((h) => h.node === "object:Aircraft" && h.column === "state"));
  assert.ok(fromTable.some((h) => h.node === "metric:aircraft_airborne"));
  assert.ok(fromTable.some((h) => h.node === "report:odin-fleet-position" && h.depth <= 3));
  // Upstream trace from a metric reaches the object and the source column.
  const up = registry.traceUpstream("metric:aircraft_avg_battery_pct");
  assert.ok(up.some((h) => h.node === "object:Aircraft" && h.column === "batteryPct"));
  assert.ok(up.some((h) => h.node === "table:aircraft" && h.column === "battery_pct"));
  // Upstream of an object includes the governed actions that write it.
  const upAircraft = registry.traceUpstream("object:Aircraft").map((h) => h.node);
  assert.ok(upAircraft.includes("action:SetAircraftQuarantine"));
  assert.ok(upAircraft.includes("action:AssignAircraftToMission"));
});

test("seed: governed actions enforce policy, preconditions, dry-run and audit on projected data", () => {
  const { registry } = seeded();
  const op = { id: "operator:sam", roles: ["operator"] };
  const agent = { id: "agent:openclaw", roles: ["agent"] };
  const auditor = { id: "auditor:lee", roles: ["auditor"] };

  // Dry-run plans the change and audits it without committing.
  const planned = registry.executeAction("AcknowledgeAlert", {
    actor: agent, targetId: "1", params: { acknowledgedBy: "operator:sam", acknowledgedAt: "2026-12-20T11:00:00.000Z" }, dryRun: true,
  });
  assert.strictEqual(planned.status, "planned");
  assert.strictEqual(planned.after?.acknowledgedBy, "operator:sam");
  assert.strictEqual(registry.getObject("Alert", "1")!.acknowledgedBy, undefined);
  assert.deepStrictEqual(planned.changedProperties, ["acknowledgedAt", "acknowledgedBy"]);

  // Apply, then the precondition (alert already acknowledged) fails.
  const applied = registry.executeAction("AcknowledgeAlert", {
    actor: agent, targetId: "1", params: { acknowledgedBy: "operator:sam", acknowledgedAt: "2026-12-20T11:00:00.000Z" },
  });
  assert.strictEqual(applied.status, "applied");
  assert.strictEqual(registry.getObject("Alert", "1")!.acknowledgedBy, "operator:sam");
  const again = registry.executeAction("AcknowledgeAlert", {
    actor: op, targetId: "1", params: { acknowledgedBy: "operator:sam", acknowledgedAt: "2026-12-20T11:05:00.000Z" },
  });
  assert.strictEqual(again.status, "precondition_failed");

  // RBAC: an auditor is not in any action's roles.
  const denied = registry.executeAction("SetAircraftQuarantine", { actor: auditor, targetId: "a1", params: { quarantined: true } });
  assert.strictEqual(denied.status, "denied");
  // Row policy: a lost aircraft cannot be quarantined.
  const lost = registry.executeAction("SetAircraftQuarantine", { actor: op, targetId: "a3", params: { quarantined: true } });
  assert.strictEqual(lost.status, "denied");
  // Row policy: a quarantined aircraft cannot be assigned to a mission.
  const quarantined = registry.executeAction("AssignAircraftToMission", { actor: op, targetId: "a2", params: { missionId: "m1" } });
  assert.strictEqual(quarantined.status, "denied");
  // Precondition: only an assigned cell can be marked covered.
  const unassigned = registry.executeAction("MarkMissionCellCovered", { actor: op, targetId: "m1:2", params: { status: "covered" } });
  assert.strictEqual(unassigned.status, "precondition_failed");
  const covered = registry.executeAction("MarkMissionCellCovered", { actor: op, targetId: "m1:1", params: { status: "covered" } });
  assert.strictEqual(covered.status, "applied");
  assert.strictEqual(registry.getObject("MissionCell", "m1:1")!.status, "covered");
  // Create action: validates parameters and refuses a duplicate id.
  const created = registry.executeAction("OpenAlert", {
    actor: op, params: { id: 3, kind: "firmware_mismatch", severity: "warning", detail: "hash mismatch", createdAt: "2026-12-20T12:00:00.000Z" },
  });
  assert.strictEqual(created.status, "applied");
  assert.strictEqual(registry.getObject("Alert", "3")!.detail, "hash mismatch");
  const dup = registry.executeAction("OpenAlert", {
    actor: op, params: { id: 3, kind: "x", severity: "info", detail: "d", createdAt: "2026-12-20T12:00:00.000Z" },
  });
  assert.strictEqual(dup.status, "invalid");

  // Every attempt above is in the hash-chained audit log, including denied, invalid and dry-run ones.
  const audit = registry.listActionAudit({ limit: 1000 });
  assert.strictEqual(audit.length, 10);
  assert.deepStrictEqual(new Set(audit.map((e) => e.status)), new Set(["planned", "applied", "precondition_failed", "denied", "invalid"]));
  assert.strictEqual(registry.verifyActionAudit().ok, true);
  assert.throws(() => registry.executeAction("NoSuchAction", { actor: op }), OntologyValidationError);
});

test("seed: tool descriptors cover every ontology route family", () => {
  const tools = ontologyToolDescriptors();
  assert.ok(tools.length >= 10);
  const names = tools.map((t) => t.name);
  assert.strictEqual(new Set(names).size, names.length);
  for (const t of tools) {
    assert.ok(t.method === "GET" || t.method === "POST");
    assert.ok(t.path.startsWith("/v1/ontology/"));
    assert.strictEqual(t.inputSchema.type, "object");
  }
  assert.ok(names.includes("ontology_compute_metric"));
  assert.ok(names.includes("ontology_execute_action"));
  assert.ok(names.includes("ontology_impact"));
});

test("seed: definitions and projections survive a file-backed reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-ontology-seed-"));
  try {
    const path = join(dir, "ontology.sqlite");
    const db = productDb();
    const first = new OntologyRegistry(path);
    seedOntology(first);
    projectProductData(db, first);
    first.close();

    const reopened = new OntologyRegistry(path);
    const second = seedOntology(reopened);
    assert.strictEqual(second.lineageEdges, 0);
    assert.strictEqual(reopened.listLinkInstances("StationHostsAircraft").length, 3);
    assert.strictEqual(reopened.computeMetric("aircraft_total").groups[0].value, 3);
    assert.strictEqual(reopened.analyzeImpact("object:Aircraft", { column: "batteryPct" }).some((h) => h.node === "metric:aircraft_avg_battery_pct"), true);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("seed: re-projection prunes ontology objects whose product row was deleted, with their links", () => {
  const { db, registry } = seeded();
  assert.ok(registry.getObject("Alert", "1"));
  assert.ok(registry.getNeighbors("Aircraft", "a1", { link: "AlertAboutAircraft" }).some((n) => n.id === "1"));
  run(db, "DELETE FROM alerts WHERE id = ?", 1);
  const res = projectProductData(db, registry);
  assert.strictEqual(res.objectsRemoved, 1);
  assert.strictEqual(registry.getObject("Alert", "1"), undefined);
  assert.ok(!registry.listObjectIds("Alert").includes("1"));
  assert.ok(!registry.getNeighbors("Aircraft", "a1").some((n) => n.objectType === "Alert"));
  assert.strictEqual(projectProductData(db, registry).objectsRemoved, 0);
  // deleteObject on a missing instance is a no-op; unknown type is rejected.
  assert.strictEqual(registry.deleteObject("Alert", "999"), false);
  assert.throws(() => registry.deleteObject("Nope", "x"), /not found/);
});
