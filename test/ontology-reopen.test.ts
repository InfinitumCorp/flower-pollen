import test from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntologyRegistry } from "../src/ontology.ts";

test("file-backed registry round-trips objects, links, paths and audit chain across reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "onto-reopen-"));
  const file = join(dir, "o.db");
  try {
    const a = new OntologyRegistry(file);
    a.registerObjectType({
      name: "Node", primaryKey: "id",
      properties: { id: { name: "id", type: "string", required: true } },
      schemaVersion: 1, metadata: {}, deprecation: { deprecated: false },
    });
    a.registerLinkType({ name: "next", sourceType: "Node", targetType: "Node", cardinality: "many-to-many" });
    for (const id of ["x", "y", "z"]) a.upsertObject("Node", { id });
    a.linkObjects("next", "x", "y");
    a.linkObjects("next", "y", "z");
    const before = a.verifyActionAudit();
    a.close();

    const b = new OntologyRegistry(file);
    const p = b.findPath({ objectType: "Node", id: "x" }, { objectType: "Node", id: "z" }, { maxDepth: 3 });
    assert.ok(p);
    assert.strictEqual(p.length, 2);
    assert.deepStrictEqual(b.verifyActionAudit(), before);
    b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
