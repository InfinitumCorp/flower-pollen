import { z } from "zod";
import { DatabaseSync } from "node:sqlite";

// Persistent Ontology Storage - Unity Catalog & Palantir style Ontology Layer

export const PropertyTypeSchema = z.enum(["string", "number", "boolean", "object", "array"]);
export type PropertyType = z.infer<typeof PropertyTypeSchema>;

export const PropertyDefinitionSchema = z.object({
  name: z.string().min(1),
  type: PropertyTypeSchema,
  description: z.string().optional(),
  required: z.boolean().default(false),
});
export type PropertyDefinition = z.infer<typeof PropertyDefinitionSchema>;

export const ObjectTypeSchema = z.object({
  name: z.string().min(1),
  primaryKey: z.string().min(1),
  properties: z.record(PropertyDefinitionSchema),
  schemaVersion: z.number().int().positive().default(1),
  metadata: z.record(z.string()).default({}),
  deprecation: z.object({
    deprecated: z.boolean().default(false),
    message: z.string().optional(),
  }).default({ deprecated: false }),
});
export type ObjectType = z.infer<typeof ObjectTypeSchema>;

export const CardinalitySchema = z.enum(["one-to-one", "one-to-many", "many-to-one", "many-to-many"]);
export type Cardinality = z.infer<typeof CardinalitySchema>;

export const LinkTypeSchema = z.object({
  name: z.string().min(1),
  sourceType: z.string().min(1),
  targetType: z.string().min(1),
  cardinality: CardinalitySchema,
  description: z.string().optional(),
});
export type LinkType = z.infer<typeof LinkTypeSchema>;

export const MetricDefinitionSchema = z.object({
  name: z.string().min(1),
  expression: z.string().min(1),
  governedBy: z.string().min(1),
  description: z.string().optional(),
});
export type MetricDefinition = z.infer<typeof MetricDefinitionSchema>;

export const LineageEdgeSchema = z.object({
  source: z.string().min(1),
  target: z.string().min(1),
  transformation: z.string().min(1),
  timestamp: z.string().min(1),
});
export type LineageEdge = z.infer<typeof LineageEdgeSchema>;

export const ActionTypeSchema = z.object({
  name: z.string().min(1),
  targetObjectType: z.string().min(1),
  parameters: z.record(PropertyDefinitionSchema),
  preconditions: z.array(z.string()).default([]),
  policyCheck: z.string().optional(),
});
export type ActionType = z.infer<typeof ActionTypeSchema>;

const ONTOLOGY_SCHEMA = `
CREATE TABLE IF NOT EXISTS ontology_objects (
  name TEXT PRIMARY KEY,
  primary_key TEXT NOT NULL,
  properties TEXT NOT NULL, -- JSON
  schema_version INTEGER NOT NULL,
  metadata TEXT NOT NULL, -- JSON
  deprecated INTEGER NOT NULL DEFAULT 0,
  deprecation_message TEXT
);

CREATE TABLE IF NOT EXISTS ontology_links (
  name TEXT PRIMARY KEY,
  source_type TEXT NOT NULL REFERENCES ontology_objects(name),
  target_type TEXT NOT NULL REFERENCES ontology_objects(name),
  cardinality TEXT NOT NULL CHECK (cardinality IN ('one-to-one','one-to-many','many-to-one','many-to-many')),
  description TEXT
);

CREATE TABLE IF NOT EXISTS ontology_metrics (
  name TEXT PRIMARY KEY,
  expression TEXT NOT NULL,
  governed_by TEXT NOT NULL,
  description TEXT
);

CREATE TABLE IF NOT EXISTS ontology_lineage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  target TEXT NOT NULL,
  transformation TEXT NOT NULL,
  timestamp TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ontology_actions (
  name TEXT PRIMARY KEY,
  target_object_type TEXT NOT NULL REFERENCES ontology_objects(name),
  parameters TEXT NOT NULL, -- JSON
  preconditions TEXT NOT NULL, -- JSON array
  policy_check TEXT
);

CREATE TABLE IF NOT EXISTS ontology_instances (
  object_type TEXT NOT NULL REFERENCES ontology_objects(name),
  instance_id TEXT NOT NULL,
  properties TEXT NOT NULL, -- JSON
  PRIMARY KEY (object_type, instance_id)
);

CREATE TABLE IF NOT EXISTS ontology_action_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action_name TEXT NOT NULL,
  target_object_type TEXT NOT NULL,
  instance_id TEXT,
  parameters TEXT NOT NULL, -- JSON
  actor TEXT NOT NULL,
  dry_run INTEGER NOT NULL,
  status TEXT NOT NULL,
  error_message TEXT,
  hash TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  timestamp TEXT NOT NULL
);
`;

export class OntologyRegistry {
  private db: DatabaseSync;

  constructor(dbPath: string = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(ONTOLOGY_SCHEMA);
  }

  registerObjectType(obj: ObjectType): void {
    const validated = ObjectTypeSchema.parse(obj);
    const existing = this.db.prepare("SELECT schema_version FROM ontology_objects WHERE name = ?").get(validated.name) as { schema_version: number } | undefined;
    
    if (existing) {
      if (validated.schemaVersion <= existing.schema_version) {
        throw new Error(`Schema version for ${validated.name} must be greater than existing version ${existing.schema_version}`);
      }
      this.db.prepare(`UPDATE ontology_objects SET 
        primary_key = ?, properties = ?, schema_version = ?, metadata = ?, deprecated = ?, deprecation_message = ? 
        WHERE name = ?`).run(
        validated.primaryKey,
        JSON.stringify(validated.properties),
        validated.schemaVersion,
        JSON.stringify(validated.metadata),
        validated.deprecation.deprecated ? 1 : 0,
        validated.deprecation.message || null,
        validated.name
      );
    } else {
      this.db.prepare(`INSERT INTO ontology_objects 
        (name, primary_key, properties, schema_version, metadata, deprecated, deprecation_message) 
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        validated.name,
        validated.primaryKey,
        JSON.stringify(validated.properties),
        validated.schemaVersion,
        JSON.stringify(validated.metadata),
        validated.deprecation.deprecated ? 1 : 0,
        validated.deprecation.message || null
      );
    }
  }

  getObjectType(name: string): ObjectType | undefined {
    const row = this.db.prepare("SELECT * FROM ontology_objects WHERE name = ?").get(name) as any;
    if (!row) return undefined;
    return {
      name: row.name,
      primaryKey: row.primary_key,
      properties: JSON.parse(row.properties),
      schemaVersion: row.schema_version,
      metadata: JSON.parse(row.metadata),
      deprecation: {
        deprecated: !!row.deprecated,
        message: row.deprecation_message || undefined
      }
    };
  }

  registerLinkType(link: LinkType): void {
    const validated = LinkTypeSchema.parse(link);
    if (!this.getObjectType(validated.sourceType)) {
      throw new Error(`Source object type ${validated.sourceType} not found in registry`);
    }
    if (!this.getObjectType(validated.targetType)) {
      throw new Error(`Target object type ${validated.targetType} not found in registry`);
    }

    this.db.prepare(`INSERT OR REPLACE INTO ontology_links 
      (name, source_type, target_type, cardinality, description) 
      VALUES (?, ?, ?, ?, ?)`).run(
      validated.name,
      validated.sourceType,
      validated.targetType,
      validated.cardinality,
      validated.description || null
    );
  }

  getLinkType(name: string): LinkType | undefined {
    const row = this.db.prepare("SELECT * FROM ontology_links WHERE name = ?").get(name) as any;
    if (!row) return undefined;
    return {
      name: row.name,
      sourceType: row.source_type,
      targetType: row.target_type,
      cardinality: row.cardinality,
      description: row.description || undefined
    };
  }

  registerMetric(metric: MetricDefinition): void {
    const validated = MetricDefinitionSchema.parse(metric);
    this.db.prepare(`INSERT OR REPLACE INTO ontology_metrics 
      (name, expression, governed_by, description) 
      VALUES (?, ?, ?, ?)`).run(
      validated.name,
      validated.expression,
      validated.governedBy,
      validated.description || null
    );
  }

  getMetric(name: string): MetricDefinition | undefined {
    const row = this.db.prepare("SELECT * FROM ontology_metrics WHERE name = ?").get(name) as any;
    if (!row) return undefined;
    return {
      name: row.name,
      expression: row.expression,
      governedBy: row.governed_by,
      description: row.description || undefined
    };
  }

  addLineageEdge(edge: LineageEdge): void {
    const validated = LineageEdgeSchema.parse(edge);
    this.db.prepare(`INSERT INTO ontology_lineage 
      (source, target, transformation, timestamp) 
      VALUES (?, ?, ?, ?)`).run(
      validated.source,
      validated.target,
      validated.transformation,
      validated.timestamp
    );
  }

  getImpactAnalysis(node: string): string[] {
    const visited = new Set<string>();
    const queue = [node];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      if (current !== node) visited.add(current);

      const targets = this.db.prepare("SELECT target FROM ontology_lineage WHERE source = ?").all(current) as { target: string }[];
      for (const t of targets) {
        if (!visited.has(t.target)) {
          queue.push(t.target);
        }
      }
    }

    return Array.from(visited);
  }

  registerActionType(action: ActionType): void {
    const validated = ActionTypeSchema.parse(action);
    if (!this.getObjectType(validated.targetObjectType)) {
      throw new Error(`Target object type ${validated.targetObjectType} not found in registry`);
    }

    this.db.prepare(`INSERT OR REPLACE INTO ontology_actions 
      (name, target_object_type, parameters, preconditions, policy_check) 
      VALUES (?, ?, ?, ?, ?)`).run(
      validated.name,
      validated.targetObjectType,
      JSON.stringify(validated.parameters),
      JSON.stringify(validated.preconditions),
      validated.policyCheck || null
    );
  }

  getActionType(name: string): ActionType | undefined {
    const row = this.db.prepare("SELECT * FROM ontology_actions WHERE name = ?").get(name) as any;
    if (!row) return undefined;
    return {
      name: row.name,
      targetObjectType: row.target_object_type,
      parameters: JSON.parse(row.parameters),
      preconditions: JSON.parse(row.preconditions),
      policyCheck: row.policy_check || undefined
    };
  }
}
