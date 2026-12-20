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

export const LineageEdgeSchema = z.object({
  source: z.string().min(1),
  target: z.string().min(1),
  transformation: z.string().min(1),
  timestamp: z.string().min(1).refine((s) => !Number.isNaN(Date.parse(s)), "timestamp must be a parseable date"),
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
  description TEXT,
  computation TEXT, -- JSON MetricComputation
  version INTEGER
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
  /** Scalar properties of the metric's object type to group by (max 3). */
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

export class OntologyValidationError extends Error {
  readonly problems: string[];
  constructor(message: string, problems: string[] = []) {
    super(problems.length ? `${message}: ${problems.join("; ")}` : message);
    this.problems = problems;
    this.name = "OntologyValidationError";
  }
}

export class OntologyRegistry {
  private db: DatabaseSync;

  constructor(dbPath: string = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(ONTOLOGY_SCHEMA);
    // Ontology files created before metric computations existed lack these columns.
    const cols = new Set((this.db.prepare("PRAGMA table_info(ontology_metrics)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("computation")) this.db.exec("ALTER TABLE ontology_metrics ADD COLUMN computation TEXT");
    if (!cols.has("version")) this.db.exec("ALTER TABLE ontology_metrics ADD COLUMN version INTEGER");
  }

  registerObjectType(obj: ObjectType): void {
    const validated = ObjectTypeSchema.parse(obj);
    if (!Object.hasOwn(validated.properties, validated.primaryKey)) {
      throw new OntologyValidationError(`Object type ${validated.name} primary key ${validated.primaryKey} is not a declared property`);
    }
    const pkType = validated.properties[validated.primaryKey].type;
    if (pkType !== "string" && pkType !== "number") {
      throw new OntologyValidationError(`Object type ${validated.name} primary key ${validated.primaryKey} must be a string or number property, not ${pkType}`);
    }
    const existing = this.db.prepare("SELECT schema_version, primary_key FROM ontology_objects WHERE name = ?").get(validated.name) as { schema_version: number; primary_key: string } | undefined;
    
    if (existing) {
      if (validated.schemaVersion <= existing.schema_version) {
        throw new Error(`Schema version for ${validated.name} must be greater than existing version ${existing.schema_version}`);
      }
      const rows = this.db.prepare("SELECT instance_id, properties FROM ontology_instances WHERE object_type = ?").all(validated.name) as { instance_id: string; properties: string }[];
      if (rows.length && validated.primaryKey !== existing.primary_key) {
        throw new OntologyValidationError(`Object type ${validated.name} has instances; its primary key cannot change from ${existing.primary_key} to ${validated.primaryKey}`);
      }
      for (const row of rows) {
        const problems = validateObjectValues(validated, JSON.parse(row.properties));
        if (problems.length) {
          throw new OntologyValidationError(`New schema for ${validated.name} would invalidate existing instance ${row.instance_id}`, problems);
        }
      }
      // Governed metrics must keep working against the new schema.
      const metricRows = this.db.prepare("SELECT name, computation FROM ontology_metrics WHERE computation IS NOT NULL").all() as { name: string; computation: string }[];
      for (const m of metricRows) {
        const comp = JSON.parse(m.computation) as MetricComputation;
        if (comp.objectType !== validated.name) continue;
        try {
          this.validateComputation(m.name, comp, validated);
        } catch (e) {
          if (e instanceof OntologyValidationError) {
            throw new OntologyValidationError(`New schema for ${validated.name} would break governed metric ${m.name}`, e.problems);
          }
          throw e;
        }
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

  registerLinkType(link: LinkType): void {
    const validated = LinkTypeSchema.parse(link);
    if (!this.getObjectType(validated.sourceType)) {
      throw new Error(`Source object type ${validated.sourceType} not found in registry`);
    }
    if (!this.getObjectType(validated.targetType)) {
      throw new Error(`Target object type ${validated.targetType} not found in registry`);
    }

    const prior = this.getLinkType(validated.name);
    if (!prior || prior.sourceType !== validated.sourceType || prior.targetType !== validated.targetType) {
      for (const t of [validated.sourceType, validated.targetType]) {
        if (this.getObjectType(t)?.deprecation.deprecated) throw new OntologyValidationError(`Link type ${validated.name} targets deprecated object type ${t}; new link types are refused`);
      }
    }
    if (prior) {
      const used = this.db.prepare("SELECT COUNT(*) AS n FROM ontology_link_instances WHERE link_name = ?").get(validated.name) as { n: number | bigint };
      if (Number(used.n) > 0) {
        if (prior.sourceType !== validated.sourceType || prior.targetType !== validated.targetType) {
          throw new OntologyValidationError(`Link type ${validated.name} has instances; its source/target types cannot change`);
        }
        const singleTarget = validated.cardinality === "one-to-one" || validated.cardinality === "many-to-one";
        const singleSource = validated.cardinality === "one-to-one" || validated.cardinality === "one-to-many";
        const bad = (col: string) => this.db.prepare(`SELECT 1 FROM ontology_link_instances WHERE link_name = ? GROUP BY ${col} HAVING COUNT(*) > 1 LIMIT 1`).get(validated.name);
        if ((singleTarget && bad("source_id")) || (singleSource && bad("target_id"))) {
          throw new OntologyValidationError(`Existing ${validated.name} instances violate cardinality ${validated.cardinality}`);
        }
      }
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

  /**
   * Register a governed metric. A metric with a computation is checked against its object type
   * (property declared and suitable for the aggregation, governed filters valid). Its computation
   * is canonical: replacing it with a different one needs a higher version, and versions never go back.
   */
  registerMetric(metric: MetricDefinition): void {
    const validated = MetricDefinitionSchema.parse(metric);
    const comp = validated.computation;
    let version: number | null = null;
    if (comp) {
      this.validateComputation(validated.name, comp);
      version = validated.version ?? 1;
      const prev = this.getMetric(validated.name);
      if (this.getObjectType(comp.objectType)?.deprecation.deprecated
        && (!prev?.computation || JSON.stringify(prev.computation) !== JSON.stringify(comp))) {
        throw new OntologyValidationError(`Metric ${validated.name} targets deprecated object type ${comp.objectType}; new or changed governed computations are refused`);
      }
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
      throw new OntologyValidationError(`Metric ${validated.name} has a governed computation; re-registering it without one would erase it`);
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

  private validateComputation(metricName: string, comp: MetricComputation, typeOverride?: ObjectType): ObjectType {
    const type = typeOverride ?? this.getObjectType(comp.objectType);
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
  computeMetric(name: string, opts: ComputeMetricOptions = {}): MetricResult {
    if (opts === null || typeof opts !== "object") throw new OntologyValidationError("metric options must be an object");
    const metric = this.getMetric(name);
    if (!metric) throw new OntologyValidationError(`Metric ${name} not found in registry`);
    if (!metric.computation) throw new OntologyValidationError(`Metric ${name} has no computation; it is documentation-only`);
    const comp = metric.computation;
    const type = this.validateComputation(name, comp);
    const groupBy = opts.groupBy ?? [];
    const limit = opts.limit ?? MAX_METRIC_GROUPS;
    const problems: string[] = [];
    if (!Array.isArray(groupBy) || groupBy.length > MAX_METRIC_GROUP_BY) problems.push(`groupBy takes at most ${MAX_METRIC_GROUP_BY} properties`);
    else {
      if (new Set(groupBy).size !== groupBy.length) problems.push("groupBy properties must be distinct");
      for (const g of groupBy) {
        const def = typeof g === "string" && Object.hasOwn(type.properties, g) ? type.properties[g] : undefined;
        if (!def) problems.push(`cannot group by ${String(g)}: not a property of ${type.name}`);
        else if (!["string", "number", "boolean"].includes(def.type)) problems.push(`cannot group by ${g}: ${def.type} is not groupable`);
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
    const groupCols = groupBy.map((_, i) => `json_extract(properties, ?) AS g${i}`);
    const groupParams = groupBy.map(path);
    const select = [...groupCols, `${agg} AS v`, "COUNT(*) AS n"].join(", ");
    const groupSql = groupBy.length ? ` GROUP BY ${groupBy.map((_, i) => `g${i}`).join(", ")} ORDER BY ${groupBy.map((_, i) => `g${i} IS NULL, g${i}`).join(", ")}` : "";
    const rows = this.db.prepare(`SELECT ${select} FROM ontology_instances WHERE ${clauses.join(" AND ")}${groupSql} LIMIT ?`)
      .all(...groupParams, ...aggParams, ...params, limit) as Record<string, unknown>[];
    const fromSql = (prop: string, v: unknown) => (v === null || v === undefined ? null : type.properties[prop].type === "boolean" ? v === 1 : v);
    const groups: MetricGroup[] = rows.map((r) => {
      const key: Record<string, unknown> = {};
      groupBy.forEach((g, i) => { key[g] = fromSql(g, r[`g${i}`]); });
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

  addLineageEdge(edge: LineageEdge): void {
    const validated = LineageEdgeSchema.parse(edge);
    const dup = this.db.prepare("SELECT 1 FROM ontology_lineage WHERE source = ? AND target = ? AND transformation = ? AND timestamp = ?")
      .get(validated.source, validated.target, validated.transformation, validated.timestamp);
    if (dup) return; // idempotent: a retried identical edge must not duplicate lineage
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
    if (typeof node !== "string") throw new OntologyValidationError("lineage node must be a string");
    const visited = new Set<string>();
    const expanded = new Set<string>();
    const queue = [node];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (expanded.has(current)) continue;
      expanded.add(current);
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
    const target = this.getObjectType(validated.targetObjectType);
    if (!target) {
      throw new Error(`Target object type ${validated.targetObjectType} not found in registry`);
    }
    if (target.deprecation?.deprecated) {
      throw new OntologyValidationError(`Action ${validated.name} targets deprecated object type ${target.name}; writes to it are refused`);
    }

    if (!validated.policyCheck && this.getActionType(validated.name)?.policyCheck) {
      throw new OntologyValidationError(`Action ${validated.name} has a policy check; re-registering it without one would remove the guard`);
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
    if (typeof name !== "string") return undefined;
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
    this.db.prepare(`INSERT INTO ontology_instances (object_type, instance_id, properties) VALUES (?, ?, ?)
      ON CONFLICT (object_type, instance_id) DO UPDATE SET properties = excluded.properties`).run(typeName, id, JSON.stringify(values));
    return id;
  }

  getObject(typeName: string, id: string): ObjectValues | undefined {
    if (typeof id !== "string") throw new OntologyValidationError("object id must be a string");
    if (typeof typeName !== "string") return undefined;
    const row = this.db.prepare("SELECT properties FROM ontology_instances WHERE object_type = ? AND instance_id = ?").get(typeName, id) as { properties: string } | undefined;
    return row ? JSON.parse(row.properties) : undefined;
  }

  /** Connect two existing objects through a registered link type, enforcing its cardinality. Idempotent. */
  linkObjects(linkName: string, sourceId: string, targetId: string): void {
    if (typeof sourceId !== "string" || typeof targetId !== "string") throw new OntologyValidationError("link endpoint ids must be strings");
    const link = this.getLinkType(linkName);
    if (!link) throw new OntologyValidationError(`Link type ${linkName} not found in registry`);
    for (const t of new Set([link.sourceType, link.targetType])) {
      if (this.getObjectType(t)?.deprecation.deprecated) throw new OntologyValidationError(`Object type ${t} is deprecated; new links to it are refused`);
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
    if (typeof sourceId !== "string" || typeof targetId !== "string") throw new OntologyValidationError("link endpoint ids must be strings");
    if (!this.getLinkType(linkName)) throw new OntologyValidationError(`Link type ${linkName} not found in registry`);
    const res = this.db.prepare("DELETE FROM ontology_link_instances WHERE link_name = ? AND source_id = ? AND target_id = ?").run(linkName, sourceId, targetId);
    return Number(res.changes) > 0;
  }

  /** Objects directly linked to (typeName, id), following outgoing and/or incoming links. */
  getNeighbors(typeName: string, id: string, opts: { link?: string; direction?: "out" | "in" | "both" } = {}): Neighbor[] {
    if (typeof id !== "string") throw new OntologyValidationError("object id must be a string");
    if (opts === null || typeof opts !== "object") throw new OntologyValidationError("neighbor options must be an object");
    const direction = opts.direction ?? "both";
    if (direction !== "out" && direction !== "in" && direction !== "both") {
      throw new OntologyValidationError('direction must be "out", "in" or "both"');
    }
    if (opts.link !== undefined && !this.getLinkType(opts.link)) throw new OntologyValidationError(`Link type ${opts.link} not found in registry`);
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
      if (f === null || typeof f !== "object") { problems.push("each filter must be an object"); continue; }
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
    if (opts === null || typeof opts !== "object") throw new OntologyValidationError("search options must be an object");
    const type = this.getObjectType(typeName);
    if (!type) throw new OntologyValidationError(`Object type ${typeName} not found in registry`);
    const problems: string[] = [];
    const clauses: string[] = ["object_type = ?"];
    const params: (string | number | null)[] = [typeName];

    this.filterClauses(type, opts.where ?? [], problems, clauses, params);
    let order = "instance_id ASC";
    if (opts.orderBy) {
      const def = Object.hasOwn(type.properties, opts.orderBy.property) ? type.properties[opts.orderBy.property] : undefined;
      if (!def) problems.push(`cannot order by ${opts.orderBy.property}: not a property of ${typeName}`);
      else if (!["string", "number", "boolean"].includes(def.type)) problems.push(`cannot order by ${opts.orderBy.property}: ${def.type} is not orderable`);
      if (opts.orderBy.direction !== undefined && opts.orderBy.direction !== "asc" && opts.orderBy.direction !== "desc") problems.push('orderBy direction must be "asc" or "desc"');
    }
    const limit = opts.limit ?? 100;
    const offset = opts.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) problems.push(`limit must be an integer 1-${MAX_SEARCH_LIMIT}`);
    if (!Number.isInteger(offset) || offset < 0) problems.push("offset must be a non-negative integer");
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
    if (opts === null || typeof opts !== "object") throw new OntologyValidationError("traverse options must be an object");
    const maxDepth = opts.maxDepth ?? 2;
    const maxNodes = opts.maxNodes ?? 1000;
    if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_TRAVERSE_DEPTH) {
      throw new OntologyValidationError(`maxDepth must be an integer 1-${MAX_TRAVERSE_DEPTH}`);
    }
    if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > 10000) throw new OntologyValidationError("maxNodes must be an integer 1-10000");
    if (opts.direction !== undefined && opts.direction !== "out" && opts.direction !== "in" && opts.direction !== "both") {
      throw new OntologyValidationError('direction must be "out", "in" or "both"');
    }
    if (opts.links !== undefined && !Array.isArray(opts.links)) throw new OntologyValidationError("links must be an array of link type names");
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
    if (from === null || typeof from !== "object" || to === null || typeof to !== "object") throw new OntologyValidationError("path endpoints must be objects");
    const reachable = this.traverse(from.objectType, from.id, { ...opts, maxNodes: 10000 });
    if (from.objectType === to.objectType && from.id === to.id) return [];
    const hit = reachable.find((r) => r.objectType === to.objectType && r.id === to.id);
    return hit?.path;
  }

  close(): void {
    this.db.close();
  }
}
