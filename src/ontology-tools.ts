/**
 * MCP-style tool descriptors for the ontology. Each descriptor names the REST route that
 * implements the tool and gives a JSON Schema for its input, so an AI agent (OpenClaw or any
 * MCP client) can discover how to query governed objects, metrics, lineage and actions without
 * guessing where to look or how a metric is computed.
 */
export interface OntologyToolDescriptor {
  name: string;
  description: string;
  method: 'GET' | 'POST';
  path: string;
  inputSchema: Record<string, unknown>;
}

const filterSchema = {
  type: 'object',
  properties: {
    property: { type: 'string', description: 'Declared property name of the object type' },
    op: { type: 'string', enum: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'exists'] },
    value: { description: 'Comparison value; omitted for exists' },
  },
  required: ['property', 'op'],
};

export function ontologyToolDescriptors(): OntologyToolDescriptor[] {
  return [
    {
      name: 'ontology_describe',
      description: 'List the ontology object types, link types, metrics and action types, or describe one object type.',
      method: 'GET',
      path: '/v1/ontology/types/{name}',
      inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Object type name; omit for the full list at GET /v1/ontology/types' } } },
    },
    {
      name: 'ontology_search_objects',
      description: 'Search the instances of one object type with typed property filters and ordering.',
      method: 'POST',
      path: '/v1/ontology/objects/{type}/search',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string' },
          where: { type: 'array', items: filterSchema, maxItems: 50 },
          orderBy: { type: 'object', properties: { property: { type: 'string' }, direction: { type: 'string', enum: ['asc', 'desc'] } }, required: ['property'] },
          limit: { type: 'integer', minimum: 1, maximum: 1000 },
          offset: { type: 'integer', minimum: 0 },
        },
        required: ['type'],
      },
    },
    {
      name: 'ontology_get_object',
      description: 'Fetch one object instance by primary key.',
      method: 'GET',
      path: '/v1/ontology/objects/{type}/{id}',
      inputSchema: { type: 'object', properties: { type: { type: 'string' }, id: { type: 'string' } }, required: ['type', 'id'] },
    },
    {
      name: 'ontology_traverse',
      description: 'Traverse link instances from one object: bounded multi-hop neighbours with the shortest path to each.',
      method: 'GET',
      path: '/v1/ontology/objects/{type}/{id}/traverse',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string' }, id: { type: 'string' },
          maxDepth: { type: 'integer', minimum: 1, maximum: 10 },
          maxNodes: { type: 'integer', minimum: 1, maximum: 10000 },
          direction: { type: 'string', enum: ['out', 'in', 'both'] },
          links: { type: 'string', description: 'Comma-separated link type names to follow' },
        },
        required: ['type', 'id'],
      },
    },
    {
      name: 'ontology_find_path',
      description: 'Shortest link path between two objects, written as Type:id.',
      method: 'GET',
      path: '/v1/ontology/path',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string' }, to: { type: 'string' },
          maxDepth: { type: 'integer', minimum: 1, maximum: 10 },
          direction: { type: 'string', enum: ['out', 'in', 'both'] },
        },
        required: ['from', 'to'],
      },
    },
    {
      name: 'ontology_compute_metric',
      description: 'Compute a governed metric with its canonical computation, optionally grouped and narrowed by filters.',
      method: 'POST',
      path: '/v1/ontology/metrics/{name}/query',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          groupBy: { type: 'array', items: { type: 'string' }, maxItems: 3 },
          where: { type: 'array', items: filterSchema, maxItems: 50 },
          limit: { type: 'integer', minimum: 1, maximum: 1000 },
        },
        required: ['name'],
      },
    },
    {
      name: 'ontology_lineage',
      description: 'Object- and field-level lineage edges, including derived metric and action edges.',
      method: 'GET',
      path: '/v1/ontology/lineage',
      inputSchema: {
        type: 'object',
        properties: {
          node: { type: 'string', description: 'kind:name node, e.g. object:Aircraft or metric:aircraft_total' },
          includeDerived: { type: 'string', enum: ['true', 'false'] },
        },
      },
    },
    {
      name: 'ontology_impact',
      description: 'Impact analysis: everything downstream of an object, field, metric or node.',
      method: 'GET',
      path: '/v1/ontology/lineage/impact',
      inputSchema: {
        type: 'object',
        properties: {
          node: { type: 'string' },
          column: { type: 'string', description: 'Field of the node to start from' },
          maxDepth: { type: 'integer', minimum: 1, maximum: 50 },
          includeDerived: { type: 'string', enum: ['true', 'false'] },
        },
        required: ['node'],
      },
    },
    {
      name: 'ontology_upstream',
      description: 'Upstream trace: every source and transformation an object, field, metric or node depends on.',
      method: 'GET',
      path: '/v1/ontology/lineage/upstream',
      inputSchema: {
        type: 'object',
        properties: {
          node: { type: 'string' },
          column: { type: 'string', description: 'Field of the node to trace from' },
          maxDepth: { type: 'integer', minimum: 1, maximum: 50 },
          includeDerived: { type: 'string', enum: ['true', 'false'] },
        },
        required: ['node'],
      },
    },
    {
      name: 'ontology_list_actions',
      description: 'List governed action types with their parameters, policies and preconditions.',
      method: 'GET',
      path: '/v1/ontology/actions',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'ontology_execute_action',
      description: 'Execute (or dry-run with dryRun: true) a governed action. Every attempt is hash-chain audited.',
      method: 'POST',
      path: '/v1/ontology/actions/{name}/execute',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          targetId: { type: ['string', 'number'] },
          params: { type: 'object' },
          dryRun: { type: 'boolean', description: 'Plan and audit without committing' },
        },
        required: ['name'],
      },
    },
    {
      name: 'ontology_audit',
      description: 'Read the append-only ontology action audit log (or verify its hash chain at /v1/ontology/audit/verify).',
      method: 'GET',
      path: '/v1/ontology/audit',
      inputSchema: {
        type: 'object',
        properties: {
          afterSeq: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 1000 },
          action: { type: 'string' },
        },
      },
    },
    {
      name: 'ontology_verify_audit',
      description: 'Verify the hash chain of the ontology action audit log; reports the first broken entry if tampered.',
      method: 'GET',
      path: '/v1/ontology/audit/verify',
      inputSchema: { type: 'object', properties: {} },
    },
  ];
}
