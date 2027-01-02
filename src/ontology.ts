import { z } from "zod";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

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

export const MetricAggregationSchema = z.enum(["count", "count_distinct", "sum", "avg", "min", "max"]);
export type MetricAggregation = z.infer<typeof MetricAggregationSchema>;

/**
 * The one canonical computation of a governed metric: an aggregation over one property of one
 * object type, optionally restricted by governed filters that every caller inherits.
 */
export const MetricComputationSchema = z.object({
  objectType: z.string().min(1),
  aggregation: MetricAggregationSchema,
  property: z.string().min(1).optional(),
  where: z.array(z.object({
    property: z.string().min(1),
    op: z.enum(["eq", "ne", "gt", "gte", "lt", "lte", "in", "contains", "exists"]),
    value: z.unknown().optional(),
  })).optional(),
});
export type MetricComputation = z.infer<typeof MetricComputationSchema>;

export const MetricDefinitionSchema = z.object({
  name: z.string().min(1),
  expression: z.string().min(1),
  governedBy: z.string().min(1),
  description: z.string().optional(),
  /** Structured, executable computation. Metrics without one are documentation-only. */
  computation: MetricComputationSchema.optional(),
  /** Version of the computation; changing a computation requires a higher version. */
  version: z.number().int().positive().optional(),
});
export type MetricDefinition = z.infer<typeof MetricDefinitionSchema>;

/**
 * One lineage edge. Nodes are "kind:name" strings (table:raw_telemetry, object:Aircraft,
 * metric:fleet_avg_battery, agent:dispatch-bot, ...). object:/metric: nodes are checked against
 * the registry. sourceColumn/targetColumn make the edge field-level; an edge without a column
 * carries the whole node, so it propagates every field.
 */
export const LineageEdgeSchema = z.object({
  source: z.string().min(1),
  target: z.string().min(1),
  transformation: z.string().min(1),
  timestamp: z.string().min(1),
  sourceColumn: z.string().min(1).optional(),
  targetColumn: z.string().min(1).optional(),
});
export type LineageEdge = z.infer<typeof LineageEdgeSchema>;

/** A stored or derived lineage edge as returned by listLineage. */
export interface LineageRecord extends LineageEdge {
  /** Row id of a stored edge; absent for derived edges. */
  id?: number;
  /** When the registry recorded the edge (audit time, set by the database). */
  recordedAt?: string;
  /** True for edges computed from metric computations and action edits. */
  derived?: boolean;
}

export interface LineageQueryOptions {
  /** Start from one field of the node instead of the whole node. */
  column?: string;
  /** Hops to follow (default 25, max MAX_LINEAGE_DEPTH). */
  maxDepth?: number;
  /** Include edges derived from metric computations and action edits (default true). */
  includeDerived?: boolean;
}

/** A node (optionally one of its fields) reached by impact analysis or an upstream trace. */
export interface LineageHit {
  node: string;
  column?: string;
  depth: number;
  /** The edge through which the node was first reached. */
  via: LineageRecord;
}

export const MAX_LINEAGE_DEPTH = 50;
const MAX_LINEAGE_HITS = 10000;

const FilterSpecSchema = z.object({
  property: z.string().min(1),
  op: z.enum(["eq", "ne", "gt", "gte", "lt", "lte", "in", "contains", "exists"]),
  value: z.unknown().optional(),
});

/**
 * Access policy of an action. roles = RBAC (actor must hold one); row = ABAC filters the target
 * object must satisfy, optionally comparing against an actor attribute; columns = property-level
 * write grants (property -> roles allowed to change it).
 */
export const ActionPolicySchema = z.object({
  roles: z.array(z.string().min(1)).optional(),
  row: z.array(FilterSpecSchema.extend({ actorAttribute: z.string().min(1).optional() })).optional(),
  columns: z.record(z.array(z.string().min(1))).optional(),
});
export type ActionPolicy = z.infer<typeof ActionPolicySchema>;

export const ActionTypeSchema = z.object({
  name: z.string().min(1),
  targetObjectType: z.string().min(1),
  parameters: z.record(PropertyDefinitionSchema),
  /** Human-readable preconditions (documentation). Executable ones go in `conditions`. */
  preconditions: z.array(z.string()).default([]),
  policyCheck: z.string().optional(),
  /** What executing the action does to the target object (default "update"). */
  kind: z.enum(["create", "update", "delete"]).optional(),
  /** Target property -> parameter whose value it receives. */
  edits: z.record(z.string().min(1)).optional(),
  /** Executable preconditions on the current target object (update/delete). */
  conditions: z.array(FilterSpecSchema).optional(),
  policy: ActionPolicySchema.optional(),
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
  description TEXT,
  computation TEXT, -- JSON MetricComputation
  version INTEGER
);

CREATE TABLE IF NOT EXISTS ontology_lineage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  target TEXT NOT NULL,
  transformation TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  source_column TEXT,
  target_column TEXT,
  recorded_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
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

CREATE TABLE IF NOT EXISTS ontology_link_instances (
  link_name TEXT NOT NULL REFERENCES ontology_links(name),
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (link_name, source_id, target_id)
);
CREATE INDEX IF NOT EXISTS ontology_link_instances_target ON ontology_link_instances (link_name, target_id);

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

const AUDIT_IMMUTABLE = `
CREATE TRIGGER IF NOT EXISTS ontology_action_audit_no_update BEFORE UPDATE ON ontology_action_audit
BEGIN SELECT RAISE(ABORT, 'ontology_action_audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ontology_action_audit_no_delete BEFORE DELETE ON ontology_action_audit
BEGIN SELECT RAISE(ABORT, 'ontology_action_audit is append-only'); END;
`;

export const AUDIT_GENESIS = "0".repeat(64);

export type ObjectValues = Record<string, unknown>;

export interface Neighbor {
  link: string;
  direction: "out" | "in";
  objectType: string;
  id: string;
}

export type FilterOp = "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "in" | "contains" | "exists";

export interface PropertyFilter {
  property: string;
  op: FilterOp;
  value?: unknown;
}

export interface SearchOptions {
  where?: PropertyFilter[];
  orderBy?: { property: string; direction?: "asc" | "desc" };
  limit?: number;
  offset?: number;
}

export interface SearchResult {
  total: number;
  objects: ObjectValues[];
}

export interface TraverseOptions {
  /** Maximum number of hops from the start object (1-10, default 2). */
  maxDepth?: number;
  /** Only follow these link types (default: all). */
  links?: string[];
  direction?: "out" | "in" | "both";
  /** Stop after this many reached objects (default 1000, max 10000). */
  maxNodes?: number;
}

export interface PathStep {
  link: string;
  direction: "out" | "in";
  objectType: string;
  id: string;
}

export interface ReachedObject {
  objectType: string;
  id: string;
  depth: number;
  /** Shortest path from the start object, one step per hop. */
  path: PathStep[];
}

const path = (prop: string) => `$."${prop.replace(/"/g, '""')}"`;
const toSql = (v: unknown): string | number | null => (typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number | null));

export interface MetricGroup {
  /** Group-by property values (empty object when ungrouped). */
  key: Record<string, unknown>;
  /** Aggregated value; null when no value qualified (avg/min/max over nothing). */
  value: number | string | null;
  /** Objects in the group after governed and caller filters. */
  count: number;
}

export interface MetricResult {
  metric: string;
  version: number;
  objectType: string;
  aggregation: MetricAggregation;
  property?: string;
  groupBy: string[];
  groups: MetricGroup[];
}

export interface ComputeMetricOptions {
  /** Scalar properties of the metric's object type to group by (max 3), or "LinkType.property" to group by a related object's property (to-one links only). */
  groupBy?: string[];
  /** Extra filters, ANDed with the metric's governed filters (they can narrow, never widen). */
  where?: PropertyFilter[];
  /** Max groups returned (1-1000, default 1000). */
  limit?: number;
}

export const MAX_METRIC_GROUP_BY = 3;
export const MAX_METRIC_GROUPS = 1000;

export const MAX_TRAVERSE_DEPTH = 10;
export const MAX_SEARCH_LIMIT = 1000;
export const MAX_INSTANCE_ID_LENGTH = 512;
export const MAX_INSTANCE_BYTES = 1_000_000;

function matchesType(value: unknown, type: PropertyType): boolean {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}

/** Check values against an object type; returns every problem found (empty = valid). */
export function validateObjectValues(type: ObjectType, values: ObjectValues): string[] {
  const errors: string[] = [];
  if (typeof values !== "object" || values === null || Array.isArray(values)) return ["values must be an object"];
  for (const [key, def] of Object.entries(type.properties)) {
    const v = values[key];
    if (v === undefined || v === null) {
      if (def.required || key === type.primaryKey) errors.push(`${key} is required`);
      continue;
    }
    if (!matchesType(v, def.type)) errors.push(`${key} must be ${def.type}`);
  }
  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(type.properties, key)) errors.push(`${key} is not a property of ${type.name}`);
  }
  if (!Object.hasOwn(type.properties, type.primaryKey)) errors.push(`primary key ${type.primaryKey} is not a declared property`);
  const pk = values[type.primaryKey];
  if (pk !== undefined && pk !== null && typeof pk !== "string" && typeof pk !== "number") {
    errors.push(`primary key ${type.primaryKey} must be a string or number`);
  }
  if (pk === "") errors.push(`primary key ${type.primaryKey} must not be empty`);
  return errors;
}

export interface ActionActor {
  id: string;
  roles?: string[];
  attributes?: Record<string, unknown>;
}

export interface ActionRequest {
  actor: ActionActor;
  /** Primary key of the target object (update/delete). */
  targetId?: string;
  params?: Record<string, unknown>;
  /** Plan and audit the change without committing it. */
  dryRun?: boolean;
}

export type ActionStatus = "applied" | "planned" | "denied" | "invalid" | "precondition_failed";

export interface AuditRef { seq: number; hash: string; prevHash: string }

export interface ActionResult {
  status: ActionStatus;
  action: string;
  kind: "create" | "update" | "delete";
  objectType: string;
  targetId?: string;
  dryRun: boolean;
  before?: ObjectValues;
  after?: ObjectValues;
  changedProperties: string[];
  problems: string[];
  audit: AuditRef;
}

export interface AuditEntry {
  seq: number; timestamp: string; action: string; objectType: string; instanceId?: string; params: unknown;
  actor: string; dryRun: boolean; status: ActionStatus; error?: string; changes: unknown; prevHash: string; hash: string;
}

function auditDigest(prev: string, ts: string, action: string, objectType: string, instanceId: string | null, params: string,
  actor: string, dryRun: boolean, status: string, error: string | null, changes: string): string {
  return createHash("sha256").update(JSON.stringify([prev, ts, action, objectType, instanceId, params, actor, dryRun, status, error, changes])).digest("hex");
}

function compareScalar(a: unknown, b: unknown): number | undefined {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return undefined;
}

/** In-memory evaluation of a property filter, matching the SQL semantics used by searchObjects. */
export function matchesFilter(values: ObjectValues, f: PropertyFilter): boolean {
  const v = Object.hasOwn(values, f.property) ? values[f.property] : undefined;
  const present = v !== undefined && v !== null;
  switch (f.op) {
    case "exists": return f.value === false ? !present : present;
    case "eq": return present && v === f.value;
    case "ne": return !present || v !== f.value;
    case "gt": case "gte": case "lt": case "lte": {
      const c = compareScalar(v, f.value);
      if (c === undefined) return false;
      return f.op === "gt" ? c > 0 : f.op === "gte" ? c >= 0 : f.op === "lt" ? c < 0 : c <= 0;
    }
    case "in": return present && Array.isArray(f.value) && f.value.includes(v);
    case "contains":
      if (typeof v === "string" && typeof f.value === "string") return v.includes(f.value);
      if (Array.isArray(v)) return v.includes(f.value);
      return false;
    default: return false;
  }
}

export class OntologyValidationError extends Error {
  readonly problems: string[];
  constructor(message: string, problems: string[] = []) {
    super(problems.length ? `${message}: ${problems.join("; ")}` : message);
    this.problems = problems;
    this.name = "OntologyValidationError";
  }
}

function parseSchema<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } }, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw new OntologyValidationError(`Invalid ${what}`, r.error.issues.map((i) => (i.path.length ? `${i.path.map(String).join(".")}: ` : "") + i.message));
}

export class OntologyRegistry {
  private db: DatabaseSync;

  constructor(dbPath: string = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      // The ontology is rebuildable from seed + projection, so WAL with synchronous=NORMAL is safe
      // and avoids one fsync per definition or link while seeding and projecting.
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    }
    this.db.exec(ONTOLOGY_SCHEMA);
    // Ontology files created before metric computations existed lack these columns.
    const cols = new Set((this.db.prepare("PRAGMA table_info(ontology_metrics)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("computation")) this.db.exec("ALTER TABLE ontology_metrics ADD COLUMN computation TEXT");
    if (!cols.has("version")) this.db.exec("ALTER TABLE ontology_metrics ADD COLUMN version INTEGER");
    const actionCols = new Set((this.db.prepare("PRAGMA table_info(ontology_actions)").all() as { name: string }[]).map((c) => c.name));
    if (!actionCols.has("spec")) this.db.exec("ALTER TABLE ontology_actions ADD COLUMN spec TEXT");
    const auditCols = new Set((this.db.prepare("PRAGMA table_info(ontology_action_audit)").all() as { name: string }[]).map((c) => c.name));
    if (!auditCols.has("changes")) this.db.exec("ALTER TABLE ontology_action_audit ADD COLUMN changes TEXT");
    const lineageCols = new Set((this.db.prepare("PRAGMA table_info(ontology_lineage)").all() as { name: string }[]).map((c) => c.name));
    if (!lineageCols.has("source_column")) this.db.exec("ALTER TABLE ontology_lineage ADD COLUMN source_column TEXT");
    if (!lineageCols.has("target_column")) this.db.exec("ALTER TABLE ontology_lineage ADD COLUMN target_column TEXT");
    // ALTER TABLE cannot add a column with a non-constant default; legacy rows keep NULL.
    if (!lineageCols.has("recorded_at")) this.db.exec("ALTER TABLE ontology_lineage ADD COLUMN recorded_at TEXT");
    this.db.exec(AUDIT_IMMUTABLE);
  }

  registerObjectType(obj: ObjectType): void {
    const validated = parseSchema(ObjectTypeSchema, obj, "object type");
    const dotted = Object.keys(validated.properties).filter((k) => k.includes("."));
    if (dotted.length) throw new OntologyValidationError(`Invalid object type ${validated.name}`, dotted.map((k) => `property ${k} must not contain "." (reserved for link dimensions)`));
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
    if (typeof name !== "string") return undefined;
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

  listObjectTypes(): ObjectType[] {
    const rows = this.db.prepare("SELECT name FROM ontology_objects ORDER BY name").all() as { name: string }[];
    return rows.map((r) => this.getObjectType(r.name)!);
  }

  registerLinkType(link: LinkType): void {
    const validated = parseSchema(LinkTypeSchema, link, "link type");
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
    if (typeof name !== "string") return undefined;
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

  listLinkTypes(): LinkType[] {
    const rows = this.db.prepare("SELECT name FROM ontology_links ORDER BY name").all() as { name: string }[];
    return rows.map((r) => this.getLinkType(r.name)!);
  }

  /**
   * Register a governed metric. A metric with a computation is checked against its object type
   * (property declared and suitable for the aggregation, governed filters valid). Its computation
   * is canonical: replacing it with a different one needs a higher version, and versions never go back.
   */
  registerMetric(metric: MetricDefinition): void {
    const validated = parseSchema(MetricDefinitionSchema, metric, "metric definition");
    const comp = validated.computation;
    let version: number | null = null;
    if (comp) {
      this.validateComputation(validated.name, comp);
      version = validated.version ?? 1;
      const prev = this.getMetric(validated.name);
      if (prev?.computation) {
        const prevVersion = prev.version ?? 1;
        const same = JSON.stringify(prev.computation) === JSON.stringify(comp);
        if (version < prevVersion) {
          throw new OntologyValidationError(`Metric ${validated.name} is at version ${prevVersion}; version ${version} would go back`);
        }
        if (!same && version === prevVersion) {
          throw new OntologyValidationError(`Metric ${validated.name} already has a different computation at version ${prevVersion}; bump the version to change it`);
        }
      }
    } else if (validated.version !== undefined) {
      throw new OntologyValidationError(`Metric ${validated.name}: version needs a computation`);
    } else if (this.getMetric(validated.name)?.computation) {
      throw new OntologyValidationError(`Metric ${validated.name} already has a governed computation; it cannot be replaced by a documentation-only definition`);
    }
    this.db.prepare(`INSERT OR REPLACE INTO ontology_metrics 
      (name, expression, governed_by, description, computation, version) 
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      validated.name,
      validated.expression,
      validated.governedBy,
      validated.description || null,
      comp ? JSON.stringify(comp) : null,
      version
    );
  }

  getMetric(name: string): MetricDefinition | undefined {
    if (typeof name !== "string") return undefined;
    const row = this.db.prepare("SELECT * FROM ontology_metrics WHERE name = ?").get(name) as any;
    if (!row) return undefined;
    const out: MetricDefinition = {
      name: row.name,
      expression: row.expression,
      governedBy: row.governed_by,
      description: row.description || undefined
    };
    if (row.computation) {
      out.computation = JSON.parse(row.computation);
      out.version = Number(row.version ?? 1);
    }
    return out;
  }

  listMetrics(): MetricDefinition[] {
    const rows = this.db.prepare("SELECT name FROM ontology_metrics ORDER BY name").all() as { name: string }[];
    return rows.map((r) => this.getMetric(r.name)!);
  }

  private validateComputation(metricName: string, comp: MetricComputation): ObjectType {
    const type = this.getObjectType(comp.objectType);
    if (!type) throw new OntologyValidationError(`Metric ${metricName}: object type ${comp.objectType} not found in registry`);
    const problems: string[] = [];
    const def = comp.property !== undefined && Object.hasOwn(type.properties, comp.property) ? type.properties[comp.property] : undefined;
    if (comp.property !== undefined && !def) problems.push(`${comp.property} is not a property of ${type.name}`);
    switch (comp.aggregation) {
      case "count":
        break;
      case "count_distinct":
        if (!comp.property) problems.push("count_distinct needs a property");
        else if (def && !["string", "number", "boolean"].includes(def.type)) problems.push(`count_distinct needs a scalar property; ${comp.property} is ${def.type}`);
        break;
      case "sum": case "avg":
        if (!comp.property) problems.push(`${comp.aggregation} needs a property`);
        else if (def && def.type !== "number") problems.push(`${comp.aggregation} needs a number property; ${comp.property} is ${def.type}`);
        break;
      case "min": case "max":
        if (!comp.property) problems.push(`${comp.aggregation} needs a property`);
        else if (def && def.type !== "number" && def.type !== "string") problems.push(`${comp.aggregation} needs a number or string property; ${comp.property} is ${def.type}`);
        break;
    }
    // Governed filters go through the same checks as search filters.
    this.filterClauses(type, (comp.where ?? []) as PropertyFilter[], problems, [], []);
    if (problems.length) throw new OntologyValidationError(`Invalid computation for metric ${metricName}`, problems);
    return type;
  }

  /**
   * Compute a governed metric with its canonical computation, optionally grouped by scalar
   * properties and narrowed by extra filters. Callers cannot change the aggregation or remove
   * the metric's governed filters.
   */
  computeMetric(name: string, rawOpts: ComputeMetricOptions = {}): MetricResult {
    if (typeof rawOpts !== "object" || rawOpts === null || Array.isArray(rawOpts)) throw new OntologyValidationError(`Invalid computation request for metric ${name}`, ["options must be an object"]);
    const opts = rawOpts;
    const metric = this.getMetric(name);
    if (!metric) throw new OntologyValidationError(`Metric ${name} not found in registry`);
    if (!metric.computation) throw new OntologyValidationError(`Metric ${name} has no computation; it is documentation-only`);
    const comp = metric.computation;
    const type = this.validateComputation(name, comp);
    const groupBy = opts.groupBy ?? [];
    const limit = opts.limit ?? MAX_METRIC_GROUPS;
    const problems: string[] = [];
    // Each dimension is a local scalar property or "LinkType.property" resolved over a link to
    // exactly one related object (a to-many join would double count, so it is rejected).
    interface Dim { name: string; local: boolean; ptype: PropertyType; link?: string; ownCol?: string; otherCol?: string; otherType?: string; prop?: string }
    const dims: Dim[] = [];
    if (!Array.isArray(groupBy) || groupBy.length > MAX_METRIC_GROUP_BY) problems.push(`groupBy takes at most ${MAX_METRIC_GROUP_BY} properties`);
    else {
      if (new Set(groupBy).size !== groupBy.length) problems.push("groupBy properties must be distinct");
      for (const g of groupBy) {
        if (typeof g === "string" && g.includes(".")) {
          const dot = g.indexOf(".");
          const linkName = g.slice(0, dot);
          const propName = g.slice(dot + 1);
          const link = this.getLinkType(linkName);
          if (!link) { problems.push(`cannot group by ${g}: link type ${linkName} not found`); continue; }
          const outbound = link.sourceType === type.name;
          if (!outbound && link.targetType !== type.name) { problems.push(`cannot group by ${g}: link ${linkName} does not touch ${type.name}`); continue; }
          const toMany = outbound ? ["one-to-many", "many-to-many"].includes(link.cardinality) : ["many-to-one", "many-to-many"].includes(link.cardinality);
          if (toMany) { problems.push(`cannot group by ${g}: link ${linkName} can relate several objects to one ${type.name}`); continue; }
          const otherType = outbound ? link.targetType : link.sourceType;
          const other = this.getObjectType(otherType);
          const def = other && Object.hasOwn(other.properties, propName) ? other.properties[propName] : undefined;
          if (!def) problems.push(`cannot group by ${g}: not a property of ${otherType}`);
          else if (!["string", "number", "boolean"].includes(def.type)) problems.push(`cannot group by ${g}: ${def.type} is not groupable`);
          else dims.push({ name: g, local: false, ptype: def.type, link: linkName, ownCol: outbound ? "source_id" : "target_id", otherCol: outbound ? "target_id" : "source_id", otherType, prop: propName });
          continue;
        }
        const def = typeof g === "string" && Object.hasOwn(type.properties, g) ? type.properties[g] : undefined;
        if (!def) problems.push(`cannot group by ${String(g)}: not a property of ${type.name}`);
        else if (!["string", "number", "boolean"].includes(def.type)) problems.push(`cannot group by ${g}: ${def.type} is not groupable`);
        else dims.push({ name: g, local: true, ptype: def.type });
      }
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_METRIC_GROUPS) problems.push(`limit must be an integer 1-${MAX_METRIC_GROUPS}`);
    const clauses: string[] = ["object_type = ?"];
    const params: (string | number | null)[] = [type.name];
    this.filterClauses(type, (comp.where ?? []) as PropertyFilter[], problems, clauses, params);
    this.filterClauses(type, opts.where ?? [], problems, clauses, params);
    if (problems.length) throw new OntologyValidationError(`Invalid computation request for metric ${name}`, problems);

    const valueExpr = "json_extract(properties, ?)";
    const agg = {
      count: comp.property ? `COUNT(${valueExpr})` : "COUNT(*)",
      count_distinct: `COUNT(DISTINCT ${valueExpr})`,
      sum: `TOTAL(${valueExpr})`,
      avg: `AVG(${valueExpr})`,
      min: `MIN(${valueExpr})`,
      max: `MAX(${valueExpr})`,
    }[comp.aggregation];
    const aggParams = agg.includes("?") ? [path(comp.property!)] : [];
    const groupCols = dims.map((d, i) => (d.local ? `json_extract(properties, ?) AS g${i}` : `d${i} AS g${i}`));
    const groupParams = dims.filter((d) => d.local).map((d) => path(d.name));
    const linkDims = dims.map((d, i) => ({ d, i })).filter((x) => !x.d.local);
    const linkCols = linkDims.map(({ d, i }) => `, (SELECT json_extract(j.properties, ?) FROM ontology_link_instances l JOIN ontology_instances j ON j.object_type = ? AND j.instance_id = l.${d.otherCol} WHERE l.link_name = ? AND l.${d.ownCol} = inst.instance_id LIMIT 1) AS d${i}`).join("");
    const linkParams = linkDims.flatMap(({ d }) => [path(d.prop!), d.otherType!, d.link!]);
    const from = linkDims.length ? `(SELECT inst.object_type, inst.instance_id, inst.properties${linkCols} FROM ontology_instances inst)` : "ontology_instances";
    const select = [...groupCols, `${agg} AS v`, "COUNT(*) AS n"].join(", ");
    const groupSql = dims.length ? ` GROUP BY ${dims.map((_, i) => `g${i}`).join(", ")} ORDER BY ${dims.map((_, i) => `g${i} IS NULL, g${i}`).join(", ")}` : "";
    const rows = this.db.prepare(`SELECT ${select} FROM ${from} WHERE ${clauses.join(" AND ")}${groupSql} LIMIT ?`)
      .all(...groupParams, ...aggParams, ...linkParams, ...params, limit) as Record<string, unknown>[];
    const fromSql = (ptype: PropertyType, v: unknown) => (v === null || v === undefined ? null : ptype === "boolean" ? v === 1 : v);
    const groups: MetricGroup[] = rows.map((r) => {
      const key: Record<string, unknown> = {};
      dims.forEach((d, i) => { key[d.name] = fromSql(d.ptype, r[`g${i}`]); });
      const raw = r.v;
      const value = raw === null || raw === undefined ? null : typeof raw === "bigint" ? Number(raw) : (raw as number | string);
      return { key, value, count: Number(r.n) };
    });
    return {
      metric: metric.name,
      version: metric.version ?? 1,
      objectType: type.name,
      aggregation: comp.aggregation,
      ...(comp.property ? { property: comp.property } : {}),
      groupBy,
      groups,
    };
  }

  /** Check an object:/metric: lineage endpoint against the registry. Other kinds are free-form. */
  private checkLineageNode(node: string, column: string | undefined, side: string, problems: string[]): void {
    const sep = node.indexOf(":");
    if (sep <= 0 || sep === node.length - 1) {
      problems.push(`${side} ${node} must look like kind:name`);
      return;
    }
    const kind = node.slice(0, sep);
    const name = node.slice(sep + 1);
    if (kind === "object") {
      const type = this.getObjectType(name);
      if (!type) problems.push(`${side} object type ${name} not found in registry`);
      else if (column !== undefined && !Object.hasOwn(type.properties, column)) problems.push(`${side} column ${column} is not a property of ${name}`);
    } else if (kind === "metric") {
      if (!this.getMetric(name)) problems.push(`${side} metric ${name} not found in registry`);
      if (column !== undefined) problems.push(`${side} metric nodes have no columns`);
    }
  }

  addLineageEdge(edge: LineageEdge): void {
    const validated = parseSchema(LineageEdgeSchema, edge, "lineage edge");
    const problems: string[] = [];
    this.checkLineageNode(validated.source, validated.sourceColumn, "source", problems);
    this.checkLineageNode(validated.target, validated.targetColumn, "target", problems);
    if (Number.isNaN(Date.parse(validated.timestamp))) problems.push(`timestamp ${validated.timestamp} is not a date`);
    if (validated.source === validated.target && validated.sourceColumn === validated.targetColumn) problems.push("an edge cannot point at itself");
    if (problems.length) throw new OntologyValidationError(`Invalid lineage edge ${validated.source} -> ${validated.target}`, problems);
    this.db.prepare(`INSERT INTO ontology_lineage
      (source, target, transformation, timestamp, source_column, target_column)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      validated.source,
      validated.target,
      validated.transformation,
      validated.timestamp,
      validated.sourceColumn ?? null,
      validated.targetColumn ?? null
    );
  }

  /**
   * Edges implied by governed definitions, computed on every call so they never go stale:
   * object fields read by a metric computation (aggregated property, governed filters) feed the
   * metric, and an action's edits write into fields of its target type.
   */
  private derivedLineage(): LineageRecord[] {
    const out: LineageRecord[] = [];
    for (const m of this.listMetrics()) {
      if (!m.computation) continue;
      const source = `object:${m.computation.objectType}`;
      const target = `metric:${m.name}`;
      const transformation = `metric:${m.computation.aggregation}@v${m.version ?? 1}`;
      const fields = new Set<string>();
      if (m.computation.property) fields.add(m.computation.property);
      for (const w of m.computation.where ?? []) fields.add(w.property);
      if (fields.size === 0) out.push({ source, target, transformation, timestamp: "", derived: true });
      for (const f of fields) out.push({ source, target, transformation, timestamp: "", sourceColumn: f, derived: true });
    }
    for (const a of this.listActionTypes()) {
      const source = `action:${a.name}`;
      const target = `object:${a.targetObjectType}`;
      const kind = a.kind ?? "update";
      const transformation = `action:${kind}`;
      if (kind !== "update") out.push({ source, target, transformation, timestamp: "", derived: true });
      for (const [prop, param] of Object.entries(a.edits ?? {})) {
        out.push({ source, target, transformation, timestamp: "", sourceColumn: param, targetColumn: prop, derived: true });
      }
    }
    return out;
  }

  /** Stored lineage edges (oldest first), plus derived ones unless includeDerived is false. */
  listLineage(opts: { node?: string; includeDerived?: boolean } = {}): LineageRecord[] {
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) throw new OntologyValidationError("Invalid lineage request", ["options must be an object"]);
    const rows = this.db.prepare("SELECT * FROM ontology_lineage ORDER BY id").all() as any[];
    const stored: LineageRecord[] = rows.map((r) => {
      const e: LineageRecord = { id: Number(r.id), source: r.source, target: r.target, transformation: r.transformation, timestamp: r.timestamp };
      if (r.source_column != null) e.sourceColumn = r.source_column;
      if (r.target_column != null) e.targetColumn = r.target_column;
      if (r.recorded_at != null) e.recordedAt = r.recorded_at;
      return e;
    });
    const all = opts.includeDerived === false ? stored : stored.concat(this.derivedLineage());
    return opts.node === undefined ? all : all.filter((e) => e.source === opts.node || e.target === opts.node);
  }

  /**
   * Breadth-first walk over lineage. A column-level start only follows edges that read that
   * column (or carry the whole node); each hop continues with the edge's column on the far side.
   */
  private walkLineage(node: string, opts: LineageQueryOptions, direction: "down" | "up"): LineageHit[] {
    const maxDepth = opts.maxDepth ?? 25;
    if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_LINEAGE_DEPTH) {
      throw new OntologyValidationError(`maxDepth must be an integer between 1 and ${MAX_LINEAGE_DEPTH}`);
    }
    const edges = this.listLineage({ includeDerived: opts.includeDerived });
    const index = new Map<string, LineageRecord[]>();
    for (const e of edges) {
      const key = direction === "down" ? e.source : e.target;
      const list = index.get(key);
      if (list) list.push(e); else index.set(key, [e]);
    }
    const stateKey = (n: string, c: string | undefined) => `${n}\u0000${c ?? ""}`;
    const seen = new Set<string>([stateKey(node, opts.column)]);
    const hits: LineageHit[] = [];
    let frontier: { node: string; column?: string }[] = [{ node, column: opts.column }];
    for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
      const next: { node: string; column?: string }[] = [];
      for (const cur of frontier) {
        for (const e of index.get(cur.node) ?? []) {
          const near = direction === "down" ? e.sourceColumn : e.targetColumn;
          if (cur.column !== undefined && near !== undefined && near !== cur.column) continue;
          const farNode = direction === "down" ? e.target : e.source;
          const farColumn = direction === "down" ? e.targetColumn : e.sourceColumn;
          const k = stateKey(farNode, farColumn);
          if (seen.has(k)) continue;
          seen.add(k);
          const hit: LineageHit = { node: farNode, depth, via: e };
          if (farColumn !== undefined) hit.column = farColumn;
          hits.push(hit);
          if (hits.length >= MAX_LINEAGE_HITS) return hits;
          next.push({ node: farNode, column: farColumn });
        }
      }
      frontier = next;
    }
    return hits;
  }

  /** Everything downstream of a node (or one of its fields), with depth and the edge used. */
  analyzeImpact(node: string, opts: LineageQueryOptions = {}): LineageHit[] {
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) throw new OntologyValidationError("Invalid lineage request", ["options must be an object"]);
    return this.walkLineage(node, opts, "down");
  }

  /** Everything upstream of a node (or one of its fields): its sources and transformations. */
  traceUpstream(node: string, opts: LineageQueryOptions = {}): LineageHit[] {
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) throw new OntologyValidationError("Invalid lineage request", ["options must be an object"]);
    return this.walkLineage(node, opts, "up");
  }

  /** Distinct downstream node names (whole-node impact). */
  getImpactAnalysis(node: string): string[] {
    const out: string[] = [];
    for (const h of this.analyzeImpact(node, { maxDepth: MAX_LINEAGE_DEPTH })) {
      if (h.node !== node && !out.includes(h.node)) out.push(h.node);
    }
    return out;
  }

  registerActionType(action: ActionType): void {
    const validated = parseSchema(ActionTypeSchema, action, "action type");
    const type = this.getObjectType(validated.targetObjectType);
    if (!type) {
      throw new Error(`Target object type ${validated.targetObjectType} not found in registry`);
    }
    const problems: string[] = [];
    const kind = validated.kind ?? "update";
    for (const [prop, param] of Object.entries(validated.edits ?? {})) {
      const def = Object.hasOwn(type.properties, prop) ? type.properties[prop] : undefined;
      const pdef = Object.hasOwn(validated.parameters, param) ? validated.parameters[param] : undefined;
      if (!def) { problems.push(`edit target ${prop} is not a property of ${type.name}`); continue; }
      if (!pdef) { problems.push(`edit ${prop} names unknown parameter ${param}`); continue; }
      if (def.type !== pdef.type) problems.push(`parameter ${param} is ${pdef.type} but ${prop} is ${def.type}`);
      if (kind === "update" && prop === type.primaryKey) problems.push(`update actions may not edit primary key ${prop}`);
    }
    if (kind === "delete" && validated.edits && Object.keys(validated.edits).length) problems.push("delete actions take no edits");
    if (kind === "create" && !Object.hasOwn(validated.edits ?? {}, type.primaryKey)) problems.push(`create actions must set primary key ${type.primaryKey}`);
    if (kind === "create" && validated.conditions?.length) problems.push("create actions have no current object to check conditions against");
    if (validated.conditions?.length) this.filterClauses(type, validated.conditions as PropertyFilter[], problems, [], []);
    for (const f of validated.policy?.row ?? []) {
      if (f.actorAttribute === undefined) { this.filterClauses(type, [f as PropertyFilter], problems, [], []); continue; }
      if (!Object.hasOwn(type.properties, f.property)) problems.push(`policy row filter: ${f.property} is not a property of ${type.name}`);
      if (!["eq", "ne", "in", "contains"].includes(f.op)) problems.push(`policy row filter on ${f.property}: actorAttribute supports eq, ne, in, contains`);
    }
    for (const prop of Object.keys(validated.policy?.columns ?? {})) {
      if (!Object.hasOwn(type.properties, prop)) problems.push(`policy column ${prop} is not a property of ${type.name}`);
    }
    if (problems.length) throw new OntologyValidationError(`Invalid action type ${validated.name}`, problems);

    const spec: Record<string, unknown> = {};
    for (const key of ["kind", "edits", "conditions", "policy"] as const) {
      if (validated[key] !== undefined) spec[key] = validated[key];
    }
    this.db.prepare(`INSERT OR REPLACE INTO ontology_actions 
      (name, target_object_type, parameters, preconditions, policy_check, spec) 
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      validated.name,
      validated.targetObjectType,
      JSON.stringify(validated.parameters),
      JSON.stringify(validated.preconditions),
      validated.policyCheck || null,
      Object.keys(spec).length ? JSON.stringify(spec) : null
    );
  }

  getActionType(name: string): ActionType | undefined {
    if (typeof name !== "string") return undefined;
    const row = this.db.prepare("SELECT * FROM ontology_actions WHERE name = ?").get(name) as any;
    if (!row) return undefined;
    return {
      name: row.name,
      targetObjectType: row.target_object_type,
      parameters: JSON.parse(row.parameters),
      preconditions: JSON.parse(row.preconditions),
      ...(row.policy_check ? { policyCheck: row.policy_check } : {}),
      ...(row.spec ? JSON.parse(row.spec) : {}),
    };
  }

  listActionTypes(): ActionType[] {
    const rows = this.db.prepare("SELECT name FROM ontology_actions ORDER BY name").all() as { name: string }[];
    return rows.map((r) => this.getActionType(r.name)!);
  }

  /** Insert or replace an object instance after validating it against its registered type. */
  upsertObject(typeName: string, values: ObjectValues): string {
    const type = this.getObjectType(typeName);
    if (!type) throw new OntologyValidationError(`Object type ${typeName} not found in registry`);
    if (type.deprecation.deprecated) {
      throw new OntologyValidationError(`Object type ${typeName} is deprecated${type.deprecation.message ? ` (${type.deprecation.message})` : ""}; writes are refused`);
    }
    const problems = validateObjectValues(type, values);
    if (problems.length) throw new OntologyValidationError(`Invalid ${typeName}`, problems);
    const id = String(values[type.primaryKey]);
    if (id.length > MAX_INSTANCE_ID_LENGTH) throw new OntologyValidationError(`Invalid ${typeName}`, [`${type.primaryKey}: exceeds ${MAX_INSTANCE_ID_LENGTH} characters`]);
    const json = JSON.stringify(values);
    if (Buffer.byteLength(json) > MAX_INSTANCE_BYTES) throw new OntologyValidationError(`Invalid ${typeName}`, [`object exceeds ${MAX_INSTANCE_BYTES} bytes`]);
    this.db.prepare(`INSERT INTO ontology_instances (object_type, instance_id, properties) VALUES (?, ?, ?)
      ON CONFLICT (object_type, instance_id) DO UPDATE SET properties = excluded.properties`).run(typeName, id, json);
    return id;
  }

  getObject(typeName: string, id: string): ObjectValues | undefined {
    if (typeof typeName !== "string" || typeof id !== "string") return undefined;
    const row = this.db.prepare("SELECT properties FROM ontology_instances WHERE object_type = ? AND instance_id = ?").get(typeName, id) as { properties: string } | undefined;
    return row ? JSON.parse(row.properties) : undefined;
  }

  /** Primary keys of every stored instance of one object type. */
  listObjectIds(typeName: string): string[] {
    if (!this.getObjectType(typeName)) throw new OntologyValidationError(`Object type ${typeName} not found in registry`);
    const rows = this.db.prepare("SELECT instance_id FROM ontology_instances WHERE object_type = ? ORDER BY instance_id").all(typeName) as { instance_id: string }[];
    return rows.map((r) => r.instance_id);
  }

  /** Remove an object instance and every link instance touching it. Returns false if it did not exist. */
  deleteObject(typeName: string, id: string): boolean {
    if (!this.getObjectType(typeName)) throw new OntologyValidationError(`Object type ${typeName} not found in registry`);
    if (typeof id !== "string") return false;
    this.db.prepare(`DELETE FROM ontology_link_instances WHERE rowid IN (
      SELECT li.rowid FROM ontology_link_instances li JOIN ontology_links l ON l.name = li.link_name
      WHERE (l.source_type = ? AND li.source_id = ?) OR (l.target_type = ? AND li.target_id = ?))`).run(typeName, id, typeName, id);
    const res = this.db.prepare("DELETE FROM ontology_instances WHERE object_type = ? AND instance_id = ?").run(typeName, id);
    return Number(res.changes) > 0;
  }

  /** Connect two existing objects through a registered link type, enforcing its cardinality. Idempotent. */
  linkObjects(linkName: string, sourceId: string, targetId: string): void {
    const link = this.getLinkType(linkName);
    if (!link) throw new OntologyValidationError(`Link type ${linkName} not found in registry`);
    for (const t of [link.sourceType, link.targetType]) {
      if (this.getObjectType(t)?.deprecation.deprecated) throw new OntologyValidationError(`Object type ${t} is deprecated; new ${linkName} links are refused`);
    }
    if (!this.getObject(link.sourceType, sourceId)) throw new OntologyValidationError(`${link.sourceType} ${sourceId} not found`);
    if (!this.getObject(link.targetType, targetId)) throw new OntologyValidationError(`${link.targetType} ${targetId} not found`);
    const exists = this.db.prepare("SELECT 1 FROM ontology_link_instances WHERE link_name = ? AND source_id = ? AND target_id = ?").get(linkName, sourceId, targetId);
    if (exists) return;
    const singleTarget = link.cardinality === "one-to-one" || link.cardinality === "many-to-one";
    const singleSource = link.cardinality === "one-to-one" || link.cardinality === "one-to-many";
    if (singleTarget) {
      const other = this.db.prepare("SELECT target_id FROM ontology_link_instances WHERE link_name = ? AND source_id = ?").get(linkName, sourceId) as { target_id: string } | undefined;
      if (other) throw new OntologyValidationError(`${linkName} is ${link.cardinality}: ${link.sourceType} ${sourceId} is already linked to ${link.targetType} ${other.target_id}`);
    }
    if (singleSource) {
      const other = this.db.prepare("SELECT source_id FROM ontology_link_instances WHERE link_name = ? AND target_id = ?").get(linkName, targetId) as { source_id: string } | undefined;
      if (other) throw new OntologyValidationError(`${linkName} is ${link.cardinality}: ${link.targetType} ${targetId} is already linked from ${link.sourceType} ${other.source_id}`);
    }
    this.db.prepare("INSERT INTO ontology_link_instances (link_name, source_id, target_id, created_at) VALUES (?, ?, ?, ?)").run(linkName, sourceId, targetId, new Date().toISOString());
  }

  unlinkObjects(linkName: string, sourceId: string, targetId: string): boolean {
    if (!this.getLinkType(linkName)) throw new OntologyValidationError(`Link type ${linkName} not found in registry`);
    if (typeof sourceId !== "string" || typeof targetId !== "string") return false;
    const res = this.db.prepare("DELETE FROM ontology_link_instances WHERE link_name = ? AND source_id = ? AND target_id = ?").run(linkName, sourceId, targetId);
    return Number(res.changes) > 0;
  }

  /** Every stored link instance of one link type (for inspection and projection sync). */
  listLinkInstances(linkName: string): { sourceId: string; targetId: string }[] {
    if (!this.getLinkType(linkName)) throw new OntologyValidationError(`Link type ${linkName} not found in registry`);
    const rows = this.db.prepare("SELECT source_id, target_id FROM ontology_link_instances WHERE link_name = ? ORDER BY source_id, target_id")
      .all(linkName) as { source_id: string; target_id: string }[];
    return rows.map((r) => ({ sourceId: r.source_id, targetId: r.target_id }));
  }

  /** Objects directly linked to (typeName, id), following outgoing and/or incoming links. */
  getNeighbors(typeName: string, id: string, opts: { link?: string; direction?: "out" | "in" | "both" } = {}): Neighbor[] {
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) throw new OntologyValidationError("Invalid neighbor request", ["options must be an object"]);
    const direction = opts.direction ?? "both";
    if (direction !== "out" && direction !== "in" && direction !== "both") {
      throw new OntologyValidationError("direction must be one of out, in, both");
    }
    if (opts.link !== undefined && typeof opts.link !== "string") throw new OntologyValidationError("Invalid neighbor request", ["link must be a string"]);
    if (typeof typeName !== "string" || typeof id !== "string") return [];
    const out: Neighbor[] = [];
    const rows = this.db.prepare(`SELECT li.link_name, li.source_id, li.target_id, l.source_type, l.target_type
      FROM ontology_link_instances li JOIN ontology_links l ON l.name = li.link_name
      WHERE (? IS NULL OR li.link_name = ?)
        AND ((l.source_type = ? AND li.source_id = ?) OR (l.target_type = ? AND li.target_id = ?))
      ORDER BY li.link_name, li.source_id, li.target_id`).all(opts.link ?? null, opts.link ?? null, typeName, id, typeName, id) as any[];
    for (const r of rows) {
      if (direction !== "in" && r.source_type === typeName && r.source_id === id) {
        out.push({ link: r.link_name, direction: "out", objectType: r.target_type, id: r.target_id });
      }
      if (direction !== "out" && r.target_type === typeName && r.target_id === id) {
        out.push({ link: r.link_name, direction: "in", objectType: r.source_type, id: r.source_id });
      }
    }
    return out;
  }

  /** Translate typed property filters into SQL over ontology_instances.properties (declared properties only). */
  private filterClauses(type: ObjectType, where: PropertyFilter[], problems: string[], clauses: string[], params: (string | number | null)[]): void {
    if (!Array.isArray(where)) { problems.push("where must be an array of filters"); return; }
    for (const f of where) {
      if (typeof f !== "object" || f === null || Array.isArray(f) || typeof f.property !== "string") { problems.push("each filter must be an object with a string property"); continue; }
      const def = Object.hasOwn(type.properties, f.property) ? type.properties[f.property] : undefined;
      if (!def) { problems.push(`${f.property} is not a property of ${type.name}`); continue; }
      const scalarOk = (v: unknown) => ["string", "number", "boolean"].includes(def.type) && matchesType(v, def.type);
      switch (f.op) {
        case "exists":
          clauses.push(f.value === false ? "json_type(properties, ?) IS NULL OR json_type(properties, ?) = 'null'" : "json_type(properties, ?) IS NOT NULL AND json_type(properties, ?) != 'null'");
          clauses[clauses.length - 1] = `(${clauses[clauses.length - 1]})`;
          params.push(path(f.property), path(f.property));
          break;
        case "eq": case "ne": case "gt": case "gte": case "lt": case "lte": {
          if (!scalarOk(f.value)) { problems.push(`${f.property} ${f.op} needs a ${def.type} value`); break; }
          if (["gt", "gte", "lt", "lte"].includes(f.op) && def.type === "boolean") { problems.push(`${f.property} ${f.op} is not defined for boolean`); break; }
          const sqlOp = { eq: "=", ne: "!=", gt: ">", gte: ">=", lt: "<", lte: "<=" }[f.op];
          clauses.push(f.op === "ne"
            ? "(json_extract(properties, ?) IS NULL OR json_extract(properties, ?) != ?)"
            : `json_extract(properties, ?) ${sqlOp} ?`);
          if (f.op === "ne") params.push(path(f.property));
          params.push(path(f.property), toSql(f.value));
          break;
        }
        case "in": {
          if (!Array.isArray(f.value) || f.value.length === 0 || f.value.length > 500 || !f.value.every(scalarOk)) {
            problems.push(`${f.property} in needs 1-500 ${def.type} values`); break;
          }
          clauses.push(`json_extract(properties, ?) IN (${f.value.map(() => "?").join(", ")})`);
          params.push(path(f.property), ...f.value.map(toSql));
          break;
        }
        case "contains": {
          if (def.type === "string" && typeof f.value === "string") {
            clauses.push("instr(json_extract(properties, ?), ?) > 0");
            params.push(path(f.property), f.value);
          } else if (def.type === "array" && ["string", "number", "boolean"].includes(typeof f.value)) {
            clauses.push("EXISTS (SELECT 1 FROM json_each(properties, ?) je WHERE je.value = ? AND je.type != 'object' AND je.type != 'array')");
            params.push(path(f.property), toSql(f.value));
          } else {
            problems.push(`${f.property} contains needs a string property with a string value or an array property with a scalar value`);
          }
          break;
        }
        default:
          problems.push(`unknown filter op ${String((f as PropertyFilter).op)}`);
      }
    }
  }

  /**
   * Filtered search over the instances of one object type. Filters may only name declared
   * properties and their values are type-checked, so an agent cannot probe undeclared fields.
   */
  searchObjects(typeName: string, opts: SearchOptions = {}): SearchResult {
    const type = this.getObjectType(typeName);
    if (!type) throw new OntologyValidationError(`Object type ${typeName} not found in registry`);
    if (opts === null || typeof opts !== "object" || Array.isArray(opts)) throw new OntologyValidationError("search options must be an object");
    const problems: string[] = [];
    const clauses: string[] = ["object_type = ?"];
    const params: (string | number | null)[] = [typeName];

    this.filterClauses(type, opts.where ?? [], problems, clauses, params);
    let order = "instance_id ASC";
    if (opts.orderBy !== undefined && (opts.orderBy === null || typeof opts.orderBy !== "object" || Array.isArray(opts.orderBy) || typeof opts.orderBy.property !== "string")) {
      problems.push("orderBy must be an object with a string property");
    } else if (opts.orderBy) {
      if (opts.orderBy.direction !== undefined && opts.orderBy.direction !== "asc" && opts.orderBy.direction !== "desc") problems.push("orderBy.direction must be asc or desc");
      const def = Object.hasOwn(type.properties, opts.orderBy.property) ? type.properties[opts.orderBy.property] : undefined;
      if (!def) problems.push(`cannot order by ${opts.orderBy.property}: not a property of ${typeName}`);
      else if (!["string", "number", "boolean"].includes(def.type)) problems.push(`cannot order by ${opts.orderBy.property}: ${def.type} is not orderable`);
    }
    const limit = opts.limit ?? 100;
    const offset = opts.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) problems.push(`limit must be an integer 1-${MAX_SEARCH_LIMIT}`);
    if (!Number.isSafeInteger(offset) || offset < 0) problems.push("offset must be a non-negative integer");
    if (problems.length) throw new OntologyValidationError(`Invalid search on ${typeName}`, problems);

    const where = clauses.join(" AND ");
    const orderParams: string[] = [];
    if (opts.orderBy) {
      order = `json_extract(properties, ?) IS NULL, json_extract(properties, ?) ${opts.orderBy.direction === "desc" ? "DESC" : "ASC"}, instance_id ASC`;
      orderParams.push(path(opts.orderBy.property), path(opts.orderBy.property));
    }
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM ontology_instances WHERE ${where}`).get(...params) as { n: number }).n;
    const rows = this.db.prepare(`SELECT properties FROM ontology_instances WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...params, ...orderParams, limit, offset) as { properties: string }[];
    return { total: Number(total), objects: rows.map((r) => JSON.parse(r.properties)) };
  }

  /**
   * Breadth-first, multi-hop traversal from one object. Each reached object is listed once, at its
   * shortest depth, with the path that reached it. Depth and node count are bounded.
   */
  traverse(typeName: string, id: string, opts: TraverseOptions = {}): ReachedObject[] {
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) throw new OntologyValidationError("Invalid traversal request", ["options must be an object"]);
    const maxDepth = opts.maxDepth ?? 2;
    const maxNodes = opts.maxNodes ?? 1000;
    if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_TRAVERSE_DEPTH) {
      throw new OntologyValidationError(`maxDepth must be an integer 1-${MAX_TRAVERSE_DEPTH}`);
    }
    if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > 10000) throw new OntologyValidationError("maxNodes must be an integer 1-10000");
    if (opts.links !== undefined && !Array.isArray(opts.links)) throw new OntologyValidationError("Invalid traversal request", ["links must be an array of link type names"]);
    for (const l of opts.links ?? []) if (!this.getLinkType(l)) throw new OntologyValidationError(`Link type ${l} not found in registry`);
    if (!this.getObject(typeName, id)) throw new OntologyValidationError(`${typeName} ${id} not found`);
    const allowed = opts.links ? new Set(opts.links) : undefined;
    const key = (t: string, i: string) => `${t}\u0000${i}`;
    const seen = new Set([key(typeName, id)]);
    const out: ReachedObject[] = [];
    let frontier: ReachedObject[] = [{ objectType: typeName, id, depth: 0, path: [] }];
    for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
      const next: ReachedObject[] = [];
      for (const node of frontier) {
        for (const n of this.getNeighbors(node.objectType, node.id, { direction: opts.direction ?? "both" })) {
          if (allowed && !allowed.has(n.link)) continue;
          const k = key(n.objectType, n.id);
          if (seen.has(k)) continue;
          seen.add(k);
          const reached = { objectType: n.objectType, id: n.id, depth, path: [...node.path, { ...n }] };
          out.push(reached);
          next.push(reached);
          if (out.length >= maxNodes) return out;
        }
      }
      frontier = next;
    }
    return out;
  }

  /** Shortest link path between two objects within maxDepth hops, or undefined if none. */
  findPath(from: { objectType: string; id: string }, to: { objectType: string; id: string }, opts: Omit<TraverseOptions, "maxNodes"> = {}): PathStep[] | undefined {
    for (const [label, end] of [["from", from], ["to", to]] as const) {
      if (typeof end !== "object" || end === null || typeof end.objectType !== "string" || typeof end.id !== "string") {
        throw new OntologyValidationError("Invalid path request", [`${label} must be { objectType, id }`]);
      }
    }
    if (from.objectType === to.objectType && from.id === to.id) return [];
    const hit = this.traverse(from.objectType, from.id, { ...opts, maxNodes: 10000 })
      .find((r) => r.objectType === to.objectType && r.id === to.id);
    return hit?.path;
  }

  /**
   * Execute (or, with dryRun, plan) a governed action. Every attempt, including denied and
   * invalid ones, is appended to the hash-chained audit log. Unknown action types throw.
   */
  executeAction(name: string, req: ActionRequest): ActionResult {
    const action = this.getActionType(name);
    if (!action) throw new OntologyValidationError(`Action type ${name} not found in registry`);
    const type = this.getObjectType(action.targetObjectType);
    if (!type) throw new OntologyValidationError(`Object type ${action.targetObjectType} not found in registry`);
    if (typeof req !== "object" || req === null || Array.isArray(req)) {
      throw new OntologyValidationError(`Invalid action request for ${name}: request must be an object`);
    }
    const kind = action.kind ?? "update";
    const dryRun = req.dryRun === true;
    const actor = req.actor ?? ({} as ActionActor);
    const params = (req.params ?? {}) as Record<string, unknown>;
    let targetId = req.targetId === undefined || req.targetId === null ? undefined : String(req.targetId);
    let before: ObjectValues | undefined;
    let after: ObjectValues | undefined;

    const finish = (status: ActionStatus, problems: string[] = []): ActionResult => {
      const changes = { before: before ?? null, after: after ?? null };
      const audit = this.appendAudit({
        action: name, objectType: type.name, instanceId: targetId ?? null, params,
        actor: typeof actor.id === "string" ? actor.id : "", dryRun, status, error: problems.join("; ") || null, changes,
      });
      const changed = before || after
        ? [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])]
            .filter((k) => JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k])).sort()
        : [];
      return { status, action: name, kind, objectType: type.name, targetId, dryRun, before, after, changedProperties: changed, problems, audit };
    };

    // 1. Actor and parameters.
    if (typeof actor.id !== "string" || actor.id === "") return finish("invalid", ["actor.id is required"]);
    if (typeof params !== "object" || params === null || Array.isArray(params)) return finish("invalid", ["params must be an object"]);
    const paramProblems: string[] = [];
    for (const [key, def] of Object.entries(action.parameters)) {
      const v = params[key];
      if (v === undefined || v === null) { if (def.required) paramProblems.push(`parameter ${key} is required`); continue; }
      if (!matchesType(v, def.type)) paramProblems.push(`parameter ${key} must be ${def.type}`);
    }
    for (const key of Object.keys(params)) {
      if (!Object.hasOwn(action.parameters, key)) paramProblems.push(`${key} is not a parameter of ${name}`);
    }
    if (paramProblems.length) return finish("invalid", paramProblems);

    // 2. Planned change.
    const edits: ObjectValues = {};
    for (const [prop, param] of Object.entries(action.edits ?? {})) {
      if (params[param] !== undefined && params[param] !== null) edits[prop] = params[param];
    }
    if (kind === "create") {
      const pk = edits[type.primaryKey];
      if (pk === undefined) return finish("invalid", [`primary key ${type.primaryKey} is required`]);
      targetId = String(pk);
      if (this.getObject(type.name, targetId)) return finish("invalid", [`${type.name} ${targetId} already exists`]);
      after = edits;
    } else {
      if (targetId === undefined) return finish("invalid", ["targetId is required"]);
      before = this.getObject(type.name, targetId);
      if (!before) return finish("invalid", [`${type.name} ${targetId} not found`]);
      after = kind === "delete" ? undefined : { ...before, ...edits };
    }

    // 3. Policy: RBAC, ABAC row filters, column grants.
    const roles = new Set(Array.isArray(actor.roles) ? actor.roles : []);
    const policy = action.policy;
    // Auditors are read-only, but may dry-run any action to preview its plan. That preview skips
    // the role and column grants only; row policies and preconditions still evaluate, and
    // nothing is committed.
    const preview = dryRun && roles.has("auditor");
    if (!preview && policy?.roles?.length && !policy.roles.some((r) => roles.has(r))) {
      return finish("denied", [`actor lacks a required role (${policy.roles.join(", ")})`]);
    }
    const rowSubject = before ?? after ?? {};
    for (const f of policy?.row ?? []) {
      let value = f.value;
      if (f.actorAttribute !== undefined) {
        const attrs = actor.attributes ?? {};
        if (!Object.hasOwn(attrs, f.actorAttribute)) return finish("denied", [`actor attribute ${f.actorAttribute} is missing`]);
        value = attrs[f.actorAttribute];
      }
      if (!matchesFilter(rowSubject, { property: f.property, op: f.op, value })) {
        return finish("denied", [`row policy ${f.property} ${f.op}${f.actorAttribute ? ` actor.${f.actorAttribute}` : ""} not satisfied`]);
      }
    }
    const touched = kind === "delete" ? Object.keys(before ?? {}) : Object.keys(edits);
    for (const prop of touched) {
      const allowed = policy?.columns?.[prop];
      if (!preview && allowed && !allowed.some((r) => roles.has(r))) return finish("denied", [`actor may not write ${prop}`]);
    }

    // 4. Executable preconditions on the current object.
    const failed = (action.conditions ?? []).filter((c) => !matchesFilter(before ?? {}, c as PropertyFilter));
    if (failed.length) return finish("precondition_failed", failed.map((c) => `${c.property} ${c.op} ${JSON.stringify(c.value)} not met`));

    // 5. Validate the resulting object.
    if (after) {
      const problems = validateObjectValues(type, after);
      if (problems.length) return finish("invalid", problems);
      if (type.deprecation.deprecated) return finish("invalid", [`object type ${type.name} is deprecated`]);
    }
    if (dryRun) return finish("planned");

    // 6. Commit the change and its audit entry atomically.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (kind === "delete") {
        this.db.prepare(`DELETE FROM ontology_link_instances WHERE
          (source_id = ? AND link_name IN (SELECT name FROM ontology_links WHERE source_type = ?)) OR
          (target_id = ? AND link_name IN (SELECT name FROM ontology_links WHERE target_type = ?))`).run(targetId!, type.name, targetId!, type.name);
        this.db.prepare("DELETE FROM ontology_instances WHERE object_type = ? AND instance_id = ?").run(type.name, targetId!);
      } else {
        this.upsertObject(type.name, after!);
      }
      const result = finish("applied");
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  private appendAudit(e: {
    action: string; objectType: string; instanceId: string | null; params: unknown; actor: string;
    dryRun: boolean; status: ActionStatus; error: string | null; changes: unknown;
  }): AuditRef {
    const prev = (this.db.prepare("SELECT hash FROM ontology_action_audit ORDER BY id DESC LIMIT 1").get() as { hash: string } | undefined)?.hash ?? AUDIT_GENESIS;
    const ts = new Date().toISOString();
    const params = JSON.stringify(e.params ?? null);
    const changes = JSON.stringify(e.changes ?? null);
    const hash = auditDigest(prev, ts, e.action, e.objectType, e.instanceId, params, e.actor, e.dryRun, e.status, e.error, changes);
    const res = this.db.prepare(`INSERT INTO ontology_action_audit
      (action_name, target_object_type, instance_id, parameters, actor, dry_run, status, error_message, hash, prev_hash, timestamp, changes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(e.action, e.objectType, e.instanceId, params, e.actor, e.dryRun ? 1 : 0, e.status, e.error, hash, prev, ts, changes);
    return { seq: Number(res.lastInsertRowid), hash, prevHash: prev };
  }

  listActionAudit(opts: { afterSeq?: number; limit?: number; action?: string } = {}): AuditEntry[] {
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) throw new OntologyValidationError("Invalid audit request", ["options must be an object"]);
    if (opts.action !== undefined && opts.action !== null && typeof opts.action !== "string") throw new OntologyValidationError("Invalid audit request", ["action must be a string"]);
    const rawLimit = Number.isFinite(opts.limit) ? Math.trunc(opts.limit as number) : 100;
    const limit = Math.min(Math.max(rawLimit, 1), MAX_SEARCH_LIMIT);
    const afterSeq = Number.isFinite(opts.afterSeq) ? Math.max(Math.trunc(opts.afterSeq as number), 0) : 0;
    const rows = this.db.prepare(`SELECT * FROM ontology_action_audit WHERE id > ? AND (? IS NULL OR action_name = ?) ORDER BY id LIMIT ?`)
      .all(afterSeq, opts.action ?? null, opts.action ?? null, limit) as any[];
    return rows.map((r) => ({
      seq: r.id, timestamp: r.timestamp, action: r.action_name, objectType: r.target_object_type, instanceId: r.instance_id ?? undefined,
      params: JSON.parse(r.parameters), actor: r.actor, dryRun: r.dry_run === 1, status: r.status, error: r.error_message ?? undefined,
      changes: r.changes ? JSON.parse(r.changes) : null, prevHash: r.prev_hash, hash: r.hash,
    }));
  }

  /** Recompute the audit hash chain; reports the first entry whose hash or link does not match. */
  verifyActionAudit(): { ok: true; entries: number; head: string } | { ok: false; brokenAt: number } {
    let prev = AUDIT_GENESIS;
    const rows = this.db.prepare("SELECT * FROM ontology_action_audit ORDER BY id").all() as any[];
    for (const r of rows) {
      const expected = auditDigest(prev, r.timestamp, r.action_name, r.target_object_type, r.instance_id ?? null, r.parameters, r.actor,
        r.dry_run === 1, r.status, r.error_message ?? null, r.changes ?? "null");
      if (r.prev_hash !== prev || r.hash !== expected) return { ok: false, brokenAt: r.id };
      prev = r.hash;
    }
    return { ok: true, entries: rows.length, head: prev };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private closed = false;
}
