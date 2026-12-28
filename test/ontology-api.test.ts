import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { openDb, run, tx, type DB } from "../src/db.ts";
import { buildApp } from "../src/app.ts";
import { createApiKey } from "../src/auth.ts";

let app: FastifyInstance;
let db: DB;
const keys: Record<string, string> = {};

before(async () => {
  db = openDb(":memory:");
  app = buildApp(db, { odin: {}, authThrottle: false });
  tx(db, () => {
    for (const role of ["commander", "operator", "auditor", "agent"]) {
      keys[role] = createApiKey(db, "test", `key-${role}`, role as "commander").key;
    }
  });
  const t = "2026-12-20T10:00:00.000Z";
  run(db, `INSERT INTO stations (id, callsign, kind, lat, lon, bay_count, status, firmware, last_seen_at, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`, "st1", "FLOWER-1", "fixed", 55.75, 37.62, 4, "online", "1.4.0", t, t);
  run(db, `INSERT INTO missions (id, name, status, station_id, area, no_go, min_alt_m, max_alt_m, max_duration_s,
           cell_size_m, h3_res, requested_aircraft, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    "m1", "Survey A", "active", "st1", "[]", "[]", 20, 120, 3600, 100, 8, 2, "commander:alice", t);
  run(db, `INSERT INTO aircraft (id, serial, station_id, bay, state, battery_pct, cycle_count, health_pct, firmware,
           mission_id, last_seen_at, created_at, quarantined) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    "a1", "PL-001", "st1", 0, "airborne", 82, 12, 97, "2.0.1", "m1", t, t, 0);
  run(db, `INSERT INTO aircraft (id, serial, station_id, bay, state, battery_pct, cycle_count, health_pct, firmware,
           mission_id, last_seen_at, created_at, quarantined) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    "a2", "PL-002", "st1", 1, "docked", 55, 40, 88, "2.0.1", null, t, t, 1);
  run(db, `INSERT INTO mission_cells (mission_id, cell_id, h3, lon, lat, status, aircraft_id) VALUES (?,?,?,?,?,?,?)`,
    "m1", 0, "883da1", 37.62, 55.75, "covered", "a1");
  run(db, `INSERT INTO mission_cells (mission_id, cell_id, h3, lon, lat, status, aircraft_id) VALUES (?,?,?,?,?,?,?)`,
    "m1", 1, "883da2", 37.63, 55.75, "assigned", "a1");
  run(db, `INSERT INTO alerts (kind, severity, aircraft_id, mission_id, station_id, detail, created_at)
           VALUES (?,?,?,?,?,?,?)`, "low_battery", "critical", "a1", "m1", "st1", "battery below return threshold", t);
  await app.ready();
});

after(() => app.close());

const call = (method: "GET" | "POST", url: string, role: string | null, payload?: unknown) => app.inject({
  method, url,
  headers: { ...(role ? { "x-api-key": keys[role] } : {}), ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
  ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
});

test("ontology API: requires a key and exposes the seeded catalog to agents", async () => {
  assert.equal((await call("GET", "/v1/ontology", null)).statusCode, 401);

  const overview = await call("GET", "/v1/ontology", "agent");
  assert.equal(overview.statusCode, 200);
  const body = overview.json();
  assert.ok(body.objectTypes.includes("Aircraft"));
  assert.ok(body.linkTypes.includes("StationHostsAircraft"));
  assert.ok(body.metrics.includes("aircraft_airborne"));
  assert.ok(body.actions.includes("AcknowledgeAlert"));

  const types = (await call("GET", "/v1/ontology/types", "agent")).json();
  assert.ok(types.objectTypes.some((t: any) => t.name === "Mission" && t.metadata.table === "missions"));
  assert.ok(types.linkTypes.some((l: any) => l.name === "SurveyTaskRequestsMission" && l.cardinality === "one-to-one"));
  assert.equal((await call("GET", "/v1/ontology/types/Aircraft", "auditor")).json().primaryKey, "id");
  assert.equal((await call("GET", "/v1/ontology/types/Nope", "auditor")).statusCode, 404);

  const tools = (await call("GET", "/v1/ontology/tools", "agent")).json().tools as { name: string; path: string }[];
  assert.ok(tools.some((t) => t.name === "ontology_compute_metric" && t.path === "/v1/ontology/metrics/{name}/query"));
  assert.ok(tools.some((t) => t.name === "ontology_execute_action"));
});

test("ontology API: projection fills the graph and agents can search, traverse and find paths", async () => {
  const denied = await call("POST", "/v1/ontology/project", "agent");
  assert.equal(denied.statusCode, 403);
  const projected = await call("POST", "/v1/ontology/project", "operator");
  assert.equal(projected.statusCode, 200);
  assert.equal(projected.json().objects, 2 + 2 + 1 + 2 + 1 - 1);
  assert.ok(projected.json().linksAdded > 0);

  const search = await call("POST", "/v1/ontology/objects/Aircraft/search", "agent", {
    where: [{ property: "state", op: "eq", value: "docked" }], orderBy: { property: "batteryPct", direction: "desc" },
  });
  assert.equal(search.statusCode, 200);
  assert.deepEqual(search.json().objects.map((o: any) => o.id), ["a2"]);
  assert.equal(search.json().total, 1);

  // Undeclared properties are refused: an agent cannot probe fields outside the ontology.
  const probe = await call("POST", "/v1/ontology/objects/Aircraft/search", "agent", {
    where: [{ property: "serial; DROP TABLE ontology_instances", op: "eq", value: "x" }],
  });
  assert.equal(probe.statusCode, 400);
  assert.equal(probe.json().error, "ontology_validation_failed");

  const one = await call("GET", "/v1/ontology/objects/Aircraft/a1", "agent");
  assert.equal(one.statusCode, 200);
  assert.equal(one.json().serial, "PL-001");
  assert.equal((await call("GET", "/v1/ontology/objects/Aircraft/zzz", "agent")).statusCode, 404);

  const neighbors = await call("GET", "/v1/ontology/objects/Station/st1/neighbors?direction=out", "agent");
  assert.equal(neighbors.statusCode, 200);
  assert.deepEqual(neighbors.json().map((n: any) => `${n.link}:${n.id}`).sort(), [
    "StationHostsAircraft:a1", "StationHostsAircraft:a2", "StationRunsMission:m1",
  ]);

  const traverse = await call("GET", "/v1/ontology/objects/Station/st1/traverse?maxDepth=2&links=StationHostsAircraft,AircraftCoversCell", "agent");
  assert.equal(traverse.statusCode, 200);
  const reached = traverse.json().map((r: any) => `${r.objectType}:${r.id}`);
  assert.ok(reached.includes("Aircraft:a1"));
  assert.ok(reached.includes("MissionCell:m1:1"));
  assert.ok(!reached.includes("Mission:m1"), "link filter must exclude StationRunsMission");
  assert.equal((await call("GET", "/v1/ontology/objects/Station/st1/traverse?maxDepth=11", "agent")).statusCode, 400);
  assert.equal((await call("GET", "/v1/ontology/objects/Station/nope/traverse", "agent")).statusCode, 404);

  const path = await call("GET", "/v1/ontology/path?from=Station:st1&to=MissionCell:m1:1&maxDepth=4", "agent");
  assert.equal(path.statusCode, 200);
  assert.deepEqual(path.json().path.map((s: any) => `${s.link}:${s.objectType}:${s.id}`), [
    "StationHostsAircraft:Aircraft:a1", "AircraftCoversCell:MissionCell:m1:1",
  ]);
  assert.equal((await call("GET", "/v1/ontology/path?from=bad&to=Station:st1", "agent")).statusCode, 400);
});

test("ontology API: governed metrics compute with group-by and cannot be widened", async () => {
  const total = await call("POST", "/v1/ontology/metrics/aircraft_total/query", "agent", { groupBy: ["state"] });
  assert.equal(total.statusCode, 200);
  assert.deepEqual(total.json().groups, [
    { key: { state: "airborne" }, value: 1, count: 1 },
    { key: { state: "docked" }, value: 1, count: 1 },
  ]);
  const airborne = await call("POST", "/v1/ontology/metrics/aircraft_airborne/query", "agent", {
    where: [{ property: "state", op: "eq", value: "docked" }],
  });
  assert.equal(airborne.json().groups[0].value, 0, "caller filters narrow but never widen the governed filter");
  assert.equal((await call("POST", "/v1/ontology/metrics/nope/query", "agent", {})).statusCode, 400);
  const metrics = (await call("GET", "/v1/ontology/metrics", "agent")).json();
  assert.ok(metrics.some((m: any) => m.name === "alerts_critical_open" && m.version === 1));
});

test("ontology API: lineage and impact analysis over the product domain", async () => {
  const impact = await call("GET", "/v1/ontology/lineage/impact?node=object:Aircraft&column=batteryPct", "agent");
  assert.equal(impact.statusCode, 200);
  assert.ok(impact.json().some((h: any) => h.node === "metric:aircraft_avg_battery_pct"));
  assert.ok(impact.json().some((h: any) => h.node === "report:odin-fleet-position"));

  const up = await call("GET", "/v1/ontology/lineage/upstream?node=metric:aircraft_avg_battery_pct", "agent");
  assert.ok(up.json().some((h: any) => h.node === "object:Aircraft" && h.column === "batteryPct"));
  assert.ok(up.json().some((h: any) => h.node === "table:aircraft" && h.column === "battery_pct"));

  const lineage = await call("GET", "/v1/ontology/lineage?node=metric:aircraft_airborne", "agent");
  assert.equal(lineage.json().length, 1);
  assert.equal(lineage.json()[0].source, "object:Aircraft");
  assert.equal(lineage.json()[0].sourceColumn, "state");
  assert.equal(lineage.json()[0].derived, true);
  assert.equal((await call("GET", "/v1/ontology/lineage/impact?node=object:Aircraft&maxDepth=99", "agent")).statusCode, 400);
});

test("ontology API: action surface enforces RBAC, dry-run, preconditions and hash-chained audit", async () => {
  const actions = (await call("GET", "/v1/ontology/actions", "agent")).json();
  assert.ok(actions.some((a: any) => a.name === "AcknowledgeAlert" && a.kind === "update"));
  assert.ok(actions.some((a: any) => a.name === "OpenAlert" && a.kind === "create"));

  // An auditor may only dry-run.
  const ack = { acknowledgedBy: "operator:sam", acknowledgedAt: "2026-12-20T11:00:00.000Z" };
  assert.equal((await call("POST", "/v1/ontology/actions/AcknowledgeAlert/execute", "auditor", { targetId: "1", params: ack })).statusCode, 403);
  const planned = await call("POST", "/v1/ontology/actions/AcknowledgeAlert/execute", "auditor", { targetId: "1", params: ack, dryRun: true });
  assert.equal(planned.statusCode, 200);
  assert.equal(planned.json().status, "planned");
  assert.equal(planned.json().audit.prevHash.length, 64);
  assert.equal((await call("GET", "/v1/ontology/objects/Alert/1", "agent")).json().acknowledgedBy, undefined);

  // An agent key holds the agent role and may acknowledge alerts.
  const applied = await call("POST", "/v1/ontology/actions/AcknowledgeAlert/execute", "agent", { targetId: "1", params: ack });
  assert.equal(applied.json().status, "applied");
  assert.equal((await call("GET", "/v1/ontology/objects/Alert/1", "agent")).json().acknowledgedBy, "operator:sam");
  // Acknowledging again fails the precondition.
  const again = await call("POST", "/v1/ontology/actions/AcknowledgeAlert/execute", "operator", { targetId: "1", params: ack });
  assert.equal(again.json().status, "precondition_failed");

  // Row policy: a quarantined aircraft cannot be assigned to a mission.
  const blocked = await call("POST", "/v1/ontology/actions/AssignAircraftToMission/execute", "operator", { targetId: "a2", params: { missionId: "m1" } });
  assert.equal(blocked.json().status, "denied");
  // Invalid parameters are reported, not applied.
  const bad = await call("POST", "/v1/ontology/actions/AcknowledgeAlert/execute", "operator", { targetId: "1", params: { ...ack, extra: 1 } });
  assert.equal(bad.json().status, "invalid");
  // Unknown action type is a 400, not a 500.
  const missing = await call("POST", "/v1/ontology/actions/NoSuchAction/execute", "operator", {});
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.json().error, "ontology_validation_failed");

  const audit = await call("GET", "/v1/ontology/audit?limit=100", "agent");
  assert.equal(audit.statusCode, 200);
  assert.deepEqual(audit.json().map((e: any) => e.status), ["planned", "applied", "precondition_failed", "denied", "invalid"]);
  assert.equal(audit.json()[0].actor, `auditor:key-auditor`);
  assert.equal((await call("GET", "/v1/ontology/audit", "operator")).statusCode, 403);
  const verify = await call("GET", "/v1/ontology/audit/verify", "auditor");
  assert.deepEqual(verify.json(), { ok: true, entries: 5, head: audit.json()[4].hash });
  assert.equal((await call("GET", "/v1/ontology/audit/verify", "agent")).statusCode, 403);
});

test("ontology API: a successful product write is visible to the next ontology read without manual projection", async () => {
  const created = await call("POST", "/v1/stations", "commander", { callsign: "LAZY-PROJ", kind: "portable", lat: 10, lon: 20, bayCount: 2 });
  assert.equal(created.statusCode, 201);
  const found = await call("POST", "/v1/ontology/objects/Station/search", "agent", {
    where: [{ property: "callsign", op: "eq", value: "LAZY-PROJ" }],
  });
  assert.equal(found.statusCode, 200);
  assert.equal(found.json().total, 1);
  assert.equal(found.json().objects[0].id, created.json().id);

  // A rejected write must not be required to trigger anything, and reads stay stable.
  const bad = await call("POST", "/v1/stations", "commander", { callsign: "" });
  assert.equal(bad.statusCode, 400);
  const again = await call("POST", "/v1/ontology/objects/Station/search", "agent", { where: [{ property: "callsign", op: "eq", value: "LAZY-PROJ" }] });
  assert.equal(again.json().total, 1);
});

test("ontology tool-call endpoint dispatches descriptors with the caller's own permissions", async () => {
  assert.equal((await call("POST", "/v1/ontology/tools/call", null, { name: "ontology_describe" })).statusCode, 401);

  const list = await call("POST", "/v1/ontology/tools/call", "agent", { name: "ontology_describe" });
  assert.equal(list.statusCode, 200);
  assert.ok(list.json().result.objectTypes.some((t: any) => t.name === "Aircraft"));

  const one = (await call("POST", "/v1/ontology/tools/call", "agent", { name: "ontology_describe", arguments: { name: "Aircraft" } })).json();
  assert.equal(one.result.primaryKey, "id");

  const search = (await call("POST", "/v1/ontology/tools/call", "agent", {
    name: "ontology_search_objects", arguments: { type: "Aircraft", where: [{ property: "state", op: "eq", value: "airborne" }] },
  })).json();
  assert.equal(search.status, 200);
  assert.ok(JSON.stringify(search.result).includes("PL-001"));

  const get = (await call("POST", "/v1/ontology/tools/call", "agent", { name: "ontology_get_object", arguments: { type: "Aircraft", id: "a1" } })).json();
  assert.equal(get.status, 200);

  const metric = await call("POST", "/v1/ontology/tools/call", "agent", { name: "ontology_compute_metric", arguments: { name: "aircraft_airborne" } });
  assert.equal(metric.statusCode, 200);

  // path arguments are required; unknown tools 404; inner denials keep their status
  assert.equal((await call("POST", "/v1/ontology/tools/call", "agent", { name: "ontology_get_object", arguments: { type: "Aircraft" } })).statusCode, 400);
  assert.equal((await call("POST", "/v1/ontology/tools/call", "agent", { name: "nope" })).statusCode, 404);
  const denied = await call("POST", "/v1/ontology/tools/call", "auditor", { name: "ontology_execute_action", arguments: { name: "AcknowledgeAlert", targetId: 1 } });
  assert.equal(denied.statusCode, 403);
});

test("tool descriptors: MCP format and path placeholders are declared in the input schema", async () => {
  const mcp = (await call("GET", "/v1/ontology/tools?format=mcp", "agent")).json().tools as Record<string, unknown>[];
  assert.ok(mcp.length > 0);
  for (const t of mcp) assert.deepEqual(Object.keys(t).sort(), ["description", "inputSchema", "name"]);
  const full = (await call("GET", "/v1/ontology/tools", "agent")).json().tools as { name: string; path: string; inputSchema: { properties?: Record<string, unknown> } }[];
  for (const t of full) {
    for (const m of t.path.matchAll(/\{(\w+)\}/g)) assert.ok(t.inputSchema.properties?.[m[1]!], `${t.name} declares ${m[1]}`);
  }
});

test("ontology API: every MCP tool descriptor maps to a registered route", async () => {
  const { ontologyToolDescriptors } = await import("../src/ontology-tools.ts");
  for (const t of ontologyToolDescriptors()) {
    const url = t.path.replace(/\{(\w+)\}/g, ":$1");
    assert.ok(app.hasRoute({ method: t.method, url }), `${t.name}: ${t.method} ${url} is not registered`);
  }
});

test("ontology API: link catalog and link instances are readable and authenticated", async () => {
  assert.equal((await call("GET", "/v1/ontology/links", null)).statusCode, 401);
  assert.equal((await call("GET", "/v1/ontology/links/StationHostsAircraft/instances", null)).statusCode, 401);

  const links = (await call("GET", "/v1/ontology/links", "agent")).json();
  assert.ok(links.some((l: { name: string }) => l.name === "StationHostsAircraft"));

  const res = await call("GET", "/v1/ontology/links/StationHostsAircraft/instances", "agent");
  assert.equal(res.statusCode, 200);
  const inst = res.json();
  assert.equal(inst.length, 2);
  assert.ok(inst.every((i: { sourceId: string }) => i.sourceId === "st1"));
  assert.deepEqual(inst.map((i: { targetId: string }) => i.targetId).sort(), ["a1", "a2"]);
});

test("ontology API: unknown link type instances are rejected", async () => {
  const res = await call("GET", "/v1/ontology/links/NoSuchLink/instances", "agent");
  assert.equal(res.statusCode, 400);
});

test("ontology API: product writes are re-projected on the next ontology read", async () => {
  const search = async () => (await call("POST", "/v1/ontology/objects/Aircraft/search", "agent", { where: [{ property: "serial", op: "eq", value: "PL-HOOK" }] })).json();
  await call("GET", "/v1/ontology", "agent");
  assert.equal(JSON.stringify(await search()).includes("PL-HOOK"), false);

  const st = await call("POST", "/v1/stations", "commander", { callsign: "FLOWER-HOOK", kind: "fixed", lat: 55.7, lon: 37.6, bayCount: 2 });
  assert.equal(st.statusCode, 201);
  const ac = await call("POST", "/v1/aircraft", "commander", { serial: "PL-HOOK", stationId: st.json().id, bay: 0 });
  assert.equal(ac.statusCode, 201);

  assert.equal(JSON.stringify(await search()).includes("PL-HOOK"), true);
});

test("ontology tool-call endpoint: lineage, impact, action dry-run and audit work end to end", async () => {
  const tc = async (role: string, name: string, args?: Record<string, unknown>) =>
    (await call("POST", "/v1/ontology/tools/call", role, { name, arguments: args })).json();

  const impact = await tc("agent", "ontology_impact", { node: "object:Aircraft" });
  assert.equal(impact.status, 200);
  assert.ok(JSON.stringify(impact.result).includes("aircraft_total"), "impact of Aircraft reaches its metrics");

  const lineage = await tc("agent", "ontology_lineage", { includeDerived: "false" });
  assert.equal(lineage.status, 200);
  assert.ok(Array.isArray(lineage.result.edges ?? lineage.result));

  const before = (await tc("agent", "ontology_audit", {})).result;
  const beforeCount = (before as unknown[]).length;
  const ack = { acknowledgedBy: "operator:tool", acknowledgedAt: "2026-12-20T12:00:00.000Z" };
  const dry = await tc("auditor", "ontology_execute_action", { name: "AcknowledgeAlert", targetId: "1", params: ack, dryRun: true });
  assert.equal(dry.status, 200);
  assert.ok(["planned", "precondition_failed"].includes(dry.result.status));
  const after = (await tc("agent", "ontology_audit", {})).result;
  assert.equal((after as unknown[]).length, beforeCount + 1, "dry-run is audited");
  assert.equal((await call("GET", "/v1/ontology/audit/verify", "auditor")).json().ok, true);
});

test("ontology API: seeded metric groups by a linked object's property over HTTP", async () => {
  const res = await call("POST", "/v1/ontology/metrics/aircraft_total/query", "agent", { groupBy: ["StationHostsAircraft.callsign"] });
  assert.equal(res.statusCode, 200);
  const groups = res.json().groups as { key: Record<string, unknown>; value: number }[];
  const g = groups.find((x) => x.key["StationHostsAircraft.callsign"] === "FLOWER-1");
  assert.ok(g, "FLOWER-1 group present");
  assert.equal(g!.value, 2);
});

test("ontology API: unknown metric, object type and object id are rejected cleanly", async () => {
  const m = await call("POST", "/v1/ontology/metrics/no_such_metric/query", "agent", {});
  assert.ok(m.statusCode >= 400 && m.statusCode < 500, `metric status ${m.statusCode}`);
  const o = await call("GET", "/v1/ontology/objects/Aircraft/does-not-exist-xyz", "agent");
  assert.equal(o.statusCode, 404);
  const n = await call("GET", "/v1/ontology/objects/NoSuchType/x/neighbors", "agent");
  assert.ok(n.statusCode >= 400 && n.statusCode < 500, `neighbors status ${n.statusCode}`);
});

test("ontology API: audit reads are role-gated, paged and action bodies are validated", async () => {
  // operators may not read the audit log; commander/auditor/agent may
  assert.equal((await call("GET", "/v1/ontology/audit", "operator")).statusCode, 403);
  assert.equal((await call("GET", "/v1/ontology/audit/verify", "agent")).statusCode, 403);
  assert.equal((await call("GET", "/v1/ontology/audit", null)).statusCode, 401);
  for (const role of ["commander", "auditor", "agent"]) {
    assert.equal((await call("GET", "/v1/ontology/audit?limit=1", role)).statusCode, 200);
  }
  // paging parameters are bounded
  assert.equal((await call("GET", "/v1/ontology/audit?limit=0", "commander")).statusCode, 400);
  assert.equal((await call("GET", "/v1/ontology/audit?limit=1001", "commander")).statusCode, 400);
  assert.equal((await call("GET", "/v1/ontology/audit?afterSeq=-1", "commander")).statusCode, 400);
  // malformed action bodies and unknown actions are rejected without writing audit entries
  const before = (await call("GET", "/v1/ontology/audit", "commander")).json().length;
  assert.equal((await call("POST", "/v1/ontology/actions/AcknowledgeAlert/execute", "commander", { dryRun: "yes" })).statusCode, 400);
  assert.equal((await call("POST", "/v1/ontology/actions/AcknowledgeAlert/execute", "commander", { params: [] })).statusCode, 400);
  assert.equal((await call("POST", "/v1/ontology/actions/NoSuchAction/execute", "commander", { dryRun: true })).statusCode, 400);
  assert.equal((await call("GET", "/v1/ontology/audit", "commander")).json().length, before);
  assert.equal((await call("GET", "/v1/ontology/audit/verify", "commander")).json().ok, true);
});

test("ontology API: non-numeric and fractional query numbers are rejected with 400", async () => {
  for (const url of [
    "/v1/ontology/objects/Station/st1/traverse?maxDepth=abc",
    "/v1/ontology/objects/Station/st1/traverse?maxDepth=1.5",
    "/v1/ontology/path?from=Station:st1&to=MissionCell:m1:1&maxDepth=abc",
    "/v1/ontology/lineage/impact?node=object:Aircraft&maxDepth=abc",
    "/v1/ontology/audit?limit=abc",
    "/v1/ontology/audit?afterSeq=1.5",
  ]) {
    assert.equal((await call("GET", url, "commander")).statusCode, 400, url);
  }
});

test("ontology_verify_audit tool verifies the chain for auditors and is denied to agents", async () => {
  const tc = async (role: string, name: string) =>
    (await call("POST", "/v1/ontology/tools/call", role, { name, arguments: {} })).json();
  const ok = await tc("commander", "ontology_verify_audit");
  assert.equal(ok.status, 200);
  assert.equal(ok.result.ok, true);
  const denied = await tc("agent", "ontology_verify_audit");
  assert.equal(denied.status, 403);
});

test("ontology_upstream tool traces sources and matches the REST route", async () => {
  const viaTool = (await call("POST", "/v1/ontology/tools/call", "agent", { name: "ontology_upstream", arguments: { node: "object:Aircraft" } })).json();
  const viaRest = (await call("GET", "/v1/ontology/lineage/upstream?node=object:Aircraft", "agent")).json();
  assert.equal(viaTool.status, 200);
  assert.deepEqual(viaTool.result, viaRest);
  const bad = await call("POST", "/v1/ontology/tools/call", "agent", { name: "ontology_upstream", arguments: {} });
  assert.equal(bad.statusCode >= 400, true);
});
