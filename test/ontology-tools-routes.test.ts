import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { buildApp } from "../src/app.ts";
import { OntologyRegistry } from "../src/ontology.ts";
import { ontologyToolDescriptors } from "../src/ontology-tools.ts";

test("every ontology tool descriptor maps to a registered route", async () => {
  const app = buildApp(openDb(":memory:"), { odin: {}, authThrottle: false, ontology: new OntologyRegistry(":memory:") });
  await app.ready();
  try {
    for (const t of ontologyToolDescriptors()) {
      const url = t.path.replace(/\{(\w+)\}/g, ":$1");
      assert.ok(app.hasRoute({ method: t.method, url }), `${t.name}: no route ${t.method} ${url}`);
    }
  } finally { await app.close(); }
});
