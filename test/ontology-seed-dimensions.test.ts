import test from "node:test";
import assert from "node:assert";
import { OntologyRegistry, OntologyValidationError } from "../src/ontology.ts";
import { projectProductData, seedOntology } from "../src/ontology-seed.ts";
import { openDb, run } from "../src/db.ts";

function fixture() {
  const db = openDb(":memory:");
  const t = "2026-12-20T10:00:00.000Z";
  for (const [id, cs, st] of [["st1", "FLOWER-1", "online"], ["st2", "FLOWER-2", "degraded"]]) {
    run(db, `INSERT INTO stations (id, callsign, kind, lat, lon, bay_count, status, firmware, last_seen_at, created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)`, id, cs, "fixed", 55.7, 37.6, 4, st, "1.4.0", t, t);
  }
  const ac = [["a1", "st1", 0], ["a2", "st1", 1], ["a3", "st2", 0]] as const;
  for (const [id, st, bay] of ac) {
    run(db, `INSERT INTO aircraft (id, serial, station_id, bay, state, battery_pct, cycle_count, health_pct, firmware,
             mission_id, last_seen_at, created_at, quarantined) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, `PL-${id}`, st, bay, "docked", 50, 1, 90, "2.0.1", null, t, t, 0);
  }
  const registry = new OntologyRegistry(":memory:");
  seedOntology(registry);
  projectProductData(db, registry);
  return registry;
}

test("seeded aircraft_total groups across the station link", () => {
  const r = fixture();
  const res = r.computeMetric("aircraft_total", { groupBy: ["StationHostsAircraft.status"] });
  const byStatus = Object.fromEntries(res.groups.map((g) => [String(g.key["StationHostsAircraft.status"]), g.value]));
  assert.deepStrictEqual(byStatus, { online: 2, degraded: 1 });
});

test("seeded station_online cannot group across a to-many link", () => {
  const r = fixture();
  assert.throws(() => r.computeMetric("station_online", { groupBy: ["StationHostsAircraft.state"] }), OntologyValidationError);
});
