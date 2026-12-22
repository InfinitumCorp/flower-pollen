import test from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { OntologyRegistry, OntologyValidationError, matchesFilter } from "../src/ontology.ts";
import type { ObjectType, ActionType } from "../src/ontology.ts";

const aircraft: ObjectType = {
  name: "Aircraft",
  primaryKey: "id",
  properties: {
    id: { name: "id", type: "string", required: true },
    status: { name: "status", type: "string", required: true },
    station: { name: "station", type: "string", required: true },
    battery: { name: "battery", type: "number", required: false },
    note: { name: "note", type: "string", required: false },
  },
  schemaVersion: 1,
  metadata: {},
  deprecation: { deprecated: false },
};

const recall: ActionType = {
  name: "RecallAircraft",
  targetObjectType: "Aircraft",
  parameters: {
    reason: { name: "reason", type: "string", required: true },
    status: { name: "status", type: "string", required: false },
  },
  preconditions: ["Aircraft.status == 'IN_FLIGHT'"],
  kind: "update",
  edits: { note: "reason", status: "status" },
  conditions: [{ property: "status", op: "eq", value: "IN_FLIGHT" }],
  policy: {
    roles: ["operator", "admin"],
    row: [{ property: "station", op: "eq", actorAttribute: "station" }],
    columns: { status: ["admin"] },
  },
};

const operator = { id: "u-op", roles: ["operator"], attributes: { station: "s1" } };
const admin = { id: "u-admin", roles: ["admin"], attributes: { station: "s1" } };

function setup(path = ":memory:") {
  const r = new OntologyRegistry(path);
  r.registerObjectType(aircraft);
  r.upsertObject("Aircraft", { id: "a1", status: "IN_FLIGHT", station: "s1", battery: 70 });
  r.upsertObject("Aircraft", { id: "a2", status: "DOCKED", station: "s1", battery: 99 });
  r.upsertObject("Aircraft", { id: "a3", status: "IN_FLIGHT", station: "s2", battery: 50 });
  r.registerActionType(recall);
  return r;
}

test("actions: registration validates edits, conditions and policies; spec round-trips", () => {
  const r = setup();
  assert.deepStrictEqual(r.getActionType("RecallAircraft"), recall);
  assert.deepStrictEqual(r.listActionTypes().map((a) => a.name), ["RecallAircraft"]);
  const bad = (patch: Partial<ActionType>, re: RegExp) =>
    assert.throws(() => r.registerActionType({ ...recall, name: "Bad", ...patch }), (e: unknown) => e instanceof OntologyValidationError && re.test((e as Error).message));
  bad({ edits: { nope: "reason" } }, /nope is not a property/);
  bad({ edits: { note: "missing" } }, /unknown parameter missing/);
  bad({ edits: { battery: "reason" } }, /reason is string but battery is number/);
  bad({ edits: { id: "reason" } }, /may not edit primary key/);
  bad({ conditions: [{ property: "ghost", op: "eq", value: 1 }] }, /ghost is not a property/);
  bad({ policy: { row: [{ property: "station", op: "gt", actorAttribute: "station" }] } }, /actorAttribute supports/);
  bad({ policy: { columns: { ghost: ["admin"] } } }, /policy column ghost/);
  bad({ kind: "create", edits: { note: "reason" }, conditions: undefined }, /must set primary key id/);
  assert.strictEqual(r.getActionType("Bad"), undefined);
});

test("actions: dry-run plans the change without committing; apply commits it", () => {
  const r = setup();
  const plan = r.executeAction("RecallAircraft", { actor: operator, targetId: "a1", params: { reason: "weather" }, dryRun: true });
  assert.strictEqual(plan.status, "planned");
  assert.deepStrictEqual(plan.changedProperties, ["note"]);
  assert.strictEqual(plan.after?.note, "weather");
  assert.strictEqual(r.getObject("Aircraft", "a1")?.note, undefined, "dry run must not write");

  const done = r.executeAction("RecallAircraft", { actor: operator, targetId: "a1", params: { reason: "weather" } });
  assert.strictEqual(done.status, "applied");
  assert.strictEqual(r.getObject("Aircraft", "a1")?.note, "weather");
  const log = r.listActionAudit();
  assert.deepStrictEqual(log.map((e) => [e.status, e.dryRun]), [["planned", true], ["applied", false]]);
  assert.strictEqual(log[1].prevHash, log[0].hash);
});

test("actions: parameter validation refuses missing, mistyped and unknown params", () => {
  const r = setup();
  const res = r.executeAction("RecallAircraft", { actor: operator, targetId: "a1", params: { status: 5, extra: true } as any });
  assert.strictEqual(res.status, "invalid");
  assert.deepStrictEqual(res.problems.sort(), ["extra is not a parameter of RecallAircraft", "parameter reason is required", "parameter status must be string"]);
  assert.strictEqual(r.executeAction("RecallAircraft", { actor: operator, targetId: "zz", params: { reason: "x" } }).status, "invalid");
  assert.strictEqual(r.executeAction("RecallAircraft", { actor: { id: "" }, targetId: "a1", params: { reason: "x" } }).status, "invalid");
  assert.throws(() => r.executeAction("Nope", { actor: operator }), /Action type Nope not found/);
});

test("actions: RBAC, ABAC row and column policies deny and are audited", () => {
  const r = setup();
  const noRole = r.executeAction("RecallAircraft", { actor: { id: "u-x", roles: ["viewer"], attributes: { station: "s1" } }, targetId: "a1", params: { reason: "x" } });
  assert.strictEqual(noRole.status, "denied");
  const otherStation = r.executeAction("RecallAircraft", { actor: operator, targetId: "a3", params: { reason: "x" } });
  assert.strictEqual(otherStation.status, "denied");
  assert.match(otherStation.problems[0], /row policy station/);
  const noAttr = r.executeAction("RecallAircraft", { actor: { id: "u-y", roles: ["operator"] }, targetId: "a1", params: { reason: "x" } });
  assert.match(noAttr.problems[0], /attribute station is missing/);
  const column = r.executeAction("RecallAircraft", { actor: operator, targetId: "a1", params: { reason: "x", status: "RETURNING" } });
  assert.strictEqual(column.status, "denied");
  assert.match(column.problems[0], /may not write status/);
  const ok = r.executeAction("RecallAircraft", { actor: admin, targetId: "a1", params: { reason: "x", status: "RETURNING" } });
  assert.strictEqual(ok.status, "applied");
  assert.strictEqual(r.getObject("Aircraft", "a1")?.status, "RETURNING");
  assert.strictEqual(r.getObject("Aircraft", "a3")?.note, undefined);
  assert.deepStrictEqual(r.listActionAudit().map((e) => e.status), ["denied", "denied", "denied", "denied", "applied"]);
});

test("actions: executable preconditions block the change", () => {
  const r = setup();
  const res = r.executeAction("RecallAircraft", { actor: operator, targetId: "a2", params: { reason: "x" } });
  assert.strictEqual(res.status, "precondition_failed");
  assert.strictEqual(r.getObject("Aircraft", "a2")?.note, undefined);
});

test("actions: create and delete kinds; delete drops the object's links", () => {
  const r = setup();
  r.registerObjectType({ ...aircraft, name: "Station", properties: { id: aircraft.properties.id } });
  r.upsertObject("Station", { id: "s1" });
  r.registerLinkType({ name: "dockedAt", sourceType: "Aircraft", targetType: "Station", cardinality: "many-to-one" });
  r.registerActionType({
    name: "RegisterAircraft", targetObjectType: "Aircraft", preconditions: [], kind: "create",
    parameters: { id: { name: "id", type: "string", required: true }, station: { name: "station", type: "string", required: true } },
    edits: { id: "id", station: "station", status: "station" },
    policy: { roles: ["admin"] },
  });
  r.registerActionType({ name: "Decommission", targetObjectType: "Aircraft", preconditions: [], kind: "delete", parameters: {}, policy: { roles: ["admin"] } });
  const created = r.executeAction("RegisterAircraft", { actor: admin, params: { id: "a9", station: "s1" } });
  assert.strictEqual(created.status, "applied");
  assert.strictEqual(created.targetId, "a9");
  assert.strictEqual(r.executeAction("RegisterAircraft", { actor: admin, params: { id: "a9", station: "s1" } }).status, "invalid");
  r.linkObjects("dockedAt", "a9", "s1");
  assert.strictEqual(r.executeAction("Decommission", { actor: operator, targetId: "a9" }).status, "denied");
  const del = r.executeAction("Decommission", { actor: admin, targetId: "a9", dryRun: true });
  assert.strictEqual(del.status, "planned");
  assert.ok(r.getObject("Aircraft", "a9"));
  assert.strictEqual(r.executeAction("Decommission", { actor: admin, targetId: "a9" }).status, "applied");
  assert.strictEqual(r.getObject("Aircraft", "a9"), undefined);
  assert.deepStrictEqual(r.getNeighbors("Station", "s1"), []);
});

test("actions: audit log is append-only and hash-chained; tampering is detected", () => {
  const dir = mkdtempSync(join(tmpdir(), "onto-actions-"));
  try {
    const file = join(dir, "ontology.db");
    const r = setup(file);
    r.executeAction("RecallAircraft", { actor: operator, targetId: "a1", params: { reason: "x" }, dryRun: true });
    r.executeAction("RecallAircraft", { actor: operator, targetId: "a1", params: { reason: "y" } });
    const v = r.verifyActionAudit();
    assert.ok(v.ok);
    assert.strictEqual(v.ok && v.entries, 2);
    r.close();

    const raw = new DatabaseSync(file);
    assert.throws(() => raw.exec("UPDATE ontology_action_audit SET actor = 'mallory'"), /append-only/);
    assert.throws(() => raw.exec("DELETE FROM ontology_action_audit"), /append-only/);
    // Someone with raw file access drops the trigger and rewrites history: the chain exposes it.
    raw.exec("DROP TRIGGER ontology_action_audit_no_update; UPDATE ontology_action_audit SET actor = 'mallory' WHERE id = 1");
    raw.close();

    const reopened = new OntologyRegistry(file);
    assert.deepStrictEqual(reopened.verifyActionAudit(), { ok: false, brokenAt: 1 });
    assert.throws(() => reopened.listActionAudit() && new DatabaseSync(file).exec("UPDATE ontology_action_audit SET actor = 'x'"), /append-only/, "trigger is re-armed on open");
    assert.strictEqual(reopened.getObject("Aircraft", "a1")?.note, "y");
    assert.deepStrictEqual(reopened.getActionType("RecallAircraft"), recall);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("matchesFilter mirrors search semantics", () => {
  const o = { a: 3, s: "hello", t: ["x", "y"], n: null };
  assert.ok(matchesFilter(o, { property: "a", op: "gte", value: 3 }));
  assert.ok(!matchesFilter(o, { property: "a", op: "gt", value: "3" }));
  assert.ok(matchesFilter(o, { property: "s", op: "contains", value: "ell" }));
  assert.ok(matchesFilter(o, { property: "t", op: "contains", value: "y" }));
  assert.ok(matchesFilter(o, { property: "n", op: "exists", value: false }));
  assert.ok(matchesFilter(o, { property: "missing", op: "ne", value: 1 }));
  assert.ok(matchesFilter(o, { property: "a", op: "in", value: [1, 3] }));
});

test("actions: audit pagination and mid-chain deletion is detected", () => {
  const dir = mkdtempSync(join(tmpdir(), "onto-audit-"));
  try {
    const file = join(dir, "ontology.db");
    const r = setup(file);
    for (const reason of ["a", "b", "c"]) r.executeAction("RecallAircraft", { actor: operator, targetId: "a1", params: { reason }, dryRun: true });
    assert.strictEqual(r.listActionAudit({ limit: 2 }).length, 2);
    const page = r.listActionAudit({ afterSeq: 2 });
    assert.deepStrictEqual(page.map((e) => e.seq), [3]);
    assert.strictEqual(r.listActionAudit({ limit: -5 }).length, 1, "limit is clamped to at least 1");
    assert.strictEqual(r.listActionAudit({ action: "Nope" }).length, 0);
    r.close();

    const raw = new DatabaseSync(file);
    raw.exec("DROP TRIGGER ontology_action_audit_no_delete; DELETE FROM ontology_action_audit WHERE id = 2");
    raw.close();
    const reopened = new OntologyRegistry(file);
    assert.deepStrictEqual(reopened.verifyActionAudit(), { ok: false, brokenAt: 3 });
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
