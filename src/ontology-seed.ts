/**
 * Ontology seed for Flower(TM) & POLLEN(TM).
 *
 * Registers the product's own domain model (src/domain/*, src/db.ts) as a governed ontology:
 * Object Types with typed properties, Link Types, governed metrics, table -> object -> consumer
 * lineage, and Action Types with RBAC/ABAC policies. Every definition is idempotent, so it can
 * run on every start; a seed change that alters an object type or metric computation must bump
 * its version.
 *
 * `projectProductData` copies the live product rows into ontology instances and link instances,
 * so search, traversal and metrics run over real fleet data. The ontology is a governed read
 * model: product writes still go through the product routes.
 */
import { type DB, all } from './db.ts';
import {
  OntologyRegistry, type ActionType, type LineageEdge, type LinkType, type MetricDefinition, type ObjectType,
  type ObjectValues, type PropertyDefinition, type PropertyType,
} from './ontology.ts';

/** Audit timestamp recorded on the seeded schema-mapping lineage edges. */
export const SEED_TIMESTAMP = '2026-12-20T00:00:00.000Z';

const prop = (name: string, type: PropertyType, required = false, description?: string): PropertyDefinition =>
  ({ name, type, required, ...(description ? { description } : {}) });

const type = (name: string, primaryKey: string, table: string, product: string, properties: Record<string, PropertyDefinition>): ObjectType => ({
  name,
  primaryKey,
  properties,
  schemaVersion: 1,
  metadata: { table, product, owner: 'fleet-operations' },
  deprecation: { deprecated: false },
});

/** Object Types mirroring the product's existing tables (src/db.ts). */
export const OBJECT_TYPES: ObjectType[] = [
  type('Station', 'id', 'stations', 'Flower', {
    id: prop('id', 'string', true, 'Flower station id'),
    callsign: prop('callsign', 'string', true),
    kind: prop('kind', 'string', true, 'fixed or portable'),
    lat: prop('lat', 'number', true),
    lon: prop('lon', 'number', true),
    bayCount: prop('bayCount', 'number', true),
    status: prop('status', 'string', true, 'online, degraded or offline'),
    firmware: prop('firmware', 'string'),
    lastSeenAt: prop('lastSeenAt', 'string'),
    createdAt: prop('createdAt', 'string', true),
  }),
  type('Aircraft', 'id', 'aircraft', 'POLLEN', {
    id: prop('id', 'string', true, 'POLLEN aircraft id'),
    serial: prop('serial', 'string', true),
    stationId: prop('stationId', 'string'),
    bay: prop('bay', 'number'),
    state: prop('state', 'string', true, 'docked, charging, ready, launching, airborne, returning, maintenance or lost'),
    batteryPct: prop('batteryPct', 'number'),
    cycleCount: prop('cycleCount', 'number'),
    healthPct: prop('healthPct', 'number'),
    firmware: prop('firmware', 'string'),
    missionId: prop('missionId', 'string'),
    quarantined: prop('quarantined', 'boolean'),
    lastSeenAt: prop('lastSeenAt', 'string'),
    createdAt: prop('createdAt', 'string', true),
  }),
  type('Mission', 'id', 'missions', 'POLLEN', {
    id: prop('id', 'string', true),
    name: prop('name', 'string', true),
    status: prop('status', 'string', true, 'draft, pending_approval, approved, active, recalling, complete or aborted'),
    stationId: prop('stationId', 'string', true),
    minAltM: prop('minAltM', 'number'),
    maxAltM: prop('maxAltM', 'number'),
    maxDurationS: prop('maxDurationS', 'number'),
    cellSizeM: prop('cellSizeM', 'number'),
    h3Resolution: prop('h3Resolution', 'number'),
    requestedAircraft: prop('requestedAircraft', 'number'),
    createdBy: prop('createdBy', 'string', true),
    approvedBy: prop('approvedBy', 'string'),
    createdAt: prop('createdAt', 'string', true),
    approvedAt: prop('approvedAt', 'string'),
    startedAt: prop('startedAt', 'string'),
    endedAt: prop('endedAt', 'string'),
  }),
  // mission_cells has a composite key (mission_id, cell_id); the ontology key is "missionId:cellId".
  type('MissionCell', 'key', 'mission_cells', 'POLLEN', {
    key: prop('key', 'string', true, 'missionId:cellId'),
    missionId: prop('missionId', 'string', true),
    cellIndex: prop('cellIndex', 'number', true),
    h3: prop('h3', 'string', true),
    lon: prop('lon', 'number', true),
    lat: prop('lat', 'number', true),
    status: prop('status', 'string', true, 'unassigned, assigned or covered'),
    aircraftId: prop('aircraftId', 'string'),
  }),
  type('Alert', 'id', 'alerts', 'POLLEN', {
    id: prop('id', 'number', true),
    kind: prop('kind', 'string', true),
    severity: prop('severity', 'string', true, 'info, warning or critical'),
    aircraftId: prop('aircraftId', 'string'),
    missionId: prop('missionId', 'string'),
    stationId: prop('stationId', 'string'),
    detail: prop('detail', 'string', true),
    createdAt: prop('createdAt', 'string', true),
    acknowledgedBy: prop('acknowledgedBy', 'string'),
    acknowledgedAt: prop('acknowledgedAt', 'string'),
  }),
  type('SurveyTask', 'id', 'survey_tasks', 'POLLEN', {
    id: prop('id', 'string', true),
    externalId: prop('externalId', 'string', true),
    source: prop('source', 'string', true),
    kind: prop('kind', 'string', true),
    missionId: prop('missionId', 'string', true),
    stationId: prop('stationId', 'string', true),
    note: prop('note', 'string'),
    createdBy: prop('createdBy', 'string', true),
    createdAt: prop('createdAt', 'string', true),
  }),
  type('FirmwareRelease', 'id', 'firmware_releases', 'POLLEN', {
    id: prop('id', 'string', true),
    target: prop('target', 'string', true, 'station or aircraft'),
    version: prop('version', 'string', true),
    sha256: prop('sha256', 'string', true),
    attestedBy: prop('attestedBy', 'string', true),
    createdAt: prop('createdAt', 'string', true),
  }),
  type('Capture', 'id', 'captures', 'POLLEN', {
    id: prop('id', 'string', true),
    aircraftId: prop('aircraftId', 'string', true),
    stationId: prop('stationId', 'string', true),
    missionId: prop('missionId', 'string'),
    uri: prop('uri', 'string', true),
    sha256: prop('sha256', 'string', true),
    bytes: prop('bytes', 'number', true),
    createdAt: prop('createdAt', 'string', true),
  }),
  type('OccupancyMap', 'id', 'occupancy_maps', 'POLLEN', {
    id: prop('id', 'string', true),
    name: prop('name', 'string', true),
    missionId: prop('missionId', 'string'),
    stationId: prop('stationId', 'string'),
    originLat: prop('originLat', 'number', true),
    originLon: prop('originLon', 'number', true),
    originAltM: prop('originAltM', 'number', true),
    resolutionM: prop('resolutionM', 'number', true),
    createdAt: prop('createdAt', 'string', true),
  }),
];

/** Link Types between the object types, named after the product relation they carry. */
export const LINK_TYPES: LinkType[] = [
  { name: 'StationHostsAircraft', sourceType: 'Station', targetType: 'Aircraft', cardinality: 'one-to-many', description: 'Aircraft docked at or assigned to a Flower station (aircraft.station_id)' },
  { name: 'StationRunsMission', sourceType: 'Station', targetType: 'Mission', cardinality: 'one-to-many', description: 'Missions planned for a Flower station (missions.station_id)' },
  { name: 'MissionFliesAircraft', sourceType: 'Mission', targetType: 'Aircraft', cardinality: 'one-to-many', description: 'Aircraft currently flying a mission (aircraft.mission_id)' },
  { name: 'MissionContainsCell', sourceType: 'Mission', targetType: 'MissionCell', cardinality: 'one-to-many', description: 'Coverage cells of a mission' },
  { name: 'AircraftCoversCell', sourceType: 'Aircraft', targetType: 'MissionCell', cardinality: 'one-to-many', description: 'Cell assigned to an aircraft (mission_cells.aircraft_id)' },
  { name: 'AlertAboutAircraft', sourceType: 'Alert', targetType: 'Aircraft', cardinality: 'many-to-one', description: 'Alert raised for an aircraft' },
  { name: 'AlertOnMission', sourceType: 'Alert', targetType: 'Mission', cardinality: 'many-to-one', description: 'Alert raised during a mission' },
  { name: 'SurveyTaskRequestsMission', sourceType: 'SurveyTask', targetType: 'Mission', cardinality: 'one-to-one', description: 'ARGUS survey task and the draft mission it created' },
  { name: 'CaptureFromAircraft', sourceType: 'Capture', targetType: 'Aircraft', cardinality: 'many-to-one', description: 'Capture offloaded from an aircraft' },
  { name: 'CaptureInMission', sourceType: 'Capture', targetType: 'Mission', cardinality: 'many-to-one', description: 'Capture recorded during a mission' },
  { name: 'MapForMission', sourceType: 'OccupancyMap', targetType: 'Mission', cardinality: 'many-to-one', description: 'Occupancy map built for a mission' },
  { name: 'MapAtStation', sourceType: 'OccupancyMap', targetType: 'Station', cardinality: 'many-to-one', description: 'Occupancy map owned by a station' },
];

/** Governed metrics: one canonical, executable computation each. */
export const METRICS: MetricDefinition[] = [
  {
    name: 'aircraft_total', expression: 'COUNT(Aircraft)', governedBy: 'fleet-operations',
    description: 'All POLLEN aircraft in the fleet',
    computation: { objectType: 'Aircraft', aggregation: 'count' }, version: 1,
  },
  {
    name: 'aircraft_airborne', expression: "COUNT(Aircraft WHERE state IN ('launching','airborne','returning'))", governedBy: 'fleet-operations',
    description: 'Aircraft in flight (launching, airborne or returning)',
    computation: { objectType: 'Aircraft', aggregation: 'count', where: [{ property: 'state', op: 'in', value: ['launching', 'airborne', 'returning'] }] }, version: 1,
  },
  {
    name: 'aircraft_avg_battery_pct', expression: 'AVG(Aircraft.batteryPct)', governedBy: 'fleet-operations',
    description: 'Mean battery percentage across the fleet',
    computation: { objectType: 'Aircraft', aggregation: 'avg', property: 'batteryPct' }, version: 1,
  },
  {
    name: 'aircraft_quarantined', expression: 'COUNT(Aircraft WHERE quarantined = true)', governedBy: 'fleet-operations',
    description: 'Aircraft held in firmware-mismatch quarantine',
    computation: { objectType: 'Aircraft', aggregation: 'count', where: [{ property: 'quarantined', op: 'eq', value: true }] }, version: 1,
  },
  {
    name: 'station_online', expression: "COUNT(Station WHERE status = 'online')", governedBy: 'fleet-operations',
    description: 'Flower stations currently online',
    computation: { objectType: 'Station', aggregation: 'count', where: [{ property: 'status', op: 'eq', value: 'online' }] }, version: 1,
  },
  {
    name: 'mission_active', expression: "COUNT(Mission WHERE status = 'active')", governedBy: 'fleet-operations',
    description: 'Missions currently active',
    computation: { objectType: 'Mission', aggregation: 'count', where: [{ property: 'status', op: 'eq', value: 'active' }] }, version: 1,
  },
  {
    name: 'mission_cells_covered', expression: "COUNT(MissionCell WHERE status = 'covered')", governedBy: 'fleet-operations',
    description: 'Coverage cells marked covered',
    computation: { objectType: 'MissionCell', aggregation: 'count', where: [{ property: 'status', op: 'eq', value: 'covered' }] }, version: 1,
  },
  {
    name: 'alerts_open', expression: 'COUNT(Alert WHERE acknowledgedAt IS NOT NULL = false)', governedBy: 'fleet-operations',
    description: 'Alerts not yet acknowledged',
    computation: { objectType: 'Alert', aggregation: 'count', where: [{ property: 'acknowledgedAt', op: 'exists', value: false }] }, version: 1,
  },
  {
    name: 'alerts_critical_open', expression: "COUNT(Alert WHERE severity = 'critical' AND acknowledgedAt IS NULL)", governedBy: 'fleet-operations',
    description: 'Unacknowledged critical alerts',
    computation: {
      objectType: 'Alert', aggregation: 'count',
      where: [{ property: 'severity', op: 'eq', value: 'critical' }, { property: 'acknowledgedAt', op: 'exists', value: false }],
    },
    version: 1,
  },
  {
    name: 'capture_bytes_total', expression: 'SUM(Capture.bytes)', governedBy: 'fleet-operations',
    description: 'Total bytes offloaded in captures',
    computation: { objectType: 'Capture', aggregation: 'sum', property: 'bytes' }, version: 1,
  },
];

/** Table column -> object property mapping, the upstream half of the lineage graph. */
export const SOURCE_COLUMNS: Record<string, { table: string; columns: Record<string, string> }> = {
  Station: {
    table: 'stations',
    columns: { id: 'id', callsign: 'callsign', kind: 'kind', lat: 'lat', lon: 'lon', bay_count: 'bayCount', status: 'status', firmware: 'firmware', last_seen_at: 'lastSeenAt', created_at: 'createdAt' },
  },
  Aircraft: {
    table: 'aircraft',
    columns: { id: 'id', serial: 'serial', station_id: 'stationId', bay: 'bay', state: 'state', battery_pct: 'batteryPct', cycle_count: 'cycleCount', health_pct: 'healthPct', firmware: 'firmware', mission_id: 'missionId', quarantined: 'quarantined', last_seen_at: 'lastSeenAt', created_at: 'createdAt' },
  },
  Mission: {
    table: 'missions',
    columns: { id: 'id', name: 'name', status: 'status', station_id: 'stationId', min_alt_m: 'minAltM', max_alt_m: 'maxAltM', max_duration_s: 'maxDurationS', cell_size_m: 'cellSizeM', h3_res: 'h3Resolution', requested_aircraft: 'requestedAircraft', created_by: 'createdBy', approved_by: 'approvedBy', created_at: 'createdAt', approved_at: 'approvedAt', started_at: 'startedAt', ended_at: 'endedAt' },
  },
  MissionCell: {
    table: 'mission_cells',
    columns: { mission_id: 'missionId', cell_id: 'cellIndex', cell_id_and_mission_id: 'key', h3: 'h3', lon: 'lon', lat: 'lat', status: 'status', aircraft_id: 'aircraftId' },
  },
  Alert: {
    table: 'alerts',
    columns: { id: 'id', kind: 'kind', severity: 'severity', aircraft_id: 'aircraftId', mission_id: 'missionId', station_id: 'stationId', detail: 'detail', created_at: 'createdAt', acknowledged_by: 'acknowledgedBy', acknowledged_at: 'acknowledgedAt' },
  },
  SurveyTask: {
    table: 'survey_tasks',
    columns: { id: 'id', external_id: 'externalId', source: 'source', kind: 'kind', mission_id: 'missionId', station_id: 'stationId', note: 'note', created_by: 'createdBy', created_at: 'createdAt' },
  },
  FirmwareRelease: {
    table: 'firmware_releases',
    columns: { id: 'id', target: 'target', version: 'version', sha256: 'sha256', attested_by: 'attestedBy', created_at: 'createdAt' },
  },
  Capture: {
    table: 'captures',
    columns: { id: 'id', aircraft_id: 'aircraftId', station_id: 'stationId', mission_id: 'missionId', uri: 'uri', sha256: 'sha256', bytes: 'bytes', created_at: 'createdAt' },
  },
  OccupancyMap: {
    table: 'occupancy_maps',
    columns: { id: 'id', name: 'name', mission_id: 'missionId', station_id: 'stationId', origin_lat: 'originLat', origin_lon: 'originLon', origin_alt_m: 'originAltM', resolution_m: 'resolutionM', created_at: 'createdAt' },
  },
};

/** Downstream consumers fed by the product objects. */
export const CONSUMER_EDGES: LineageEdge[] = [
  { source: 'object:Station', target: 'report:odin-fleet-position', transformation: 'feed:odin-fleet-position', timestamp: SEED_TIMESTAMP },
  { source: 'object:Aircraft', target: 'report:odin-fleet-position', transformation: 'feed:odin-fleet-position', timestamp: SEED_TIMESTAMP },
  { source: 'object:Mission', target: 'report:argus-task-status', transformation: 'feed:argus-task-status', timestamp: SEED_TIMESTAMP },
  { source: 'object:Aircraft', target: 'agent:openclaw-fleet-assistant', transformation: 'agent-query', timestamp: SEED_TIMESTAMP },
];

/** Stored lineage: table columns feeding each object type, then object types feeding consumers. */
export function seedLineage(): LineageEdge[] {
  const edges: LineageEdge[] = [];
  for (const [objectType, src] of Object.entries(SOURCE_COLUMNS)) {
    for (const [column, property] of Object.entries(src.columns)) {
      const derived = column === 'cell_id_and_mission_id';
      edges.push({
        source: `table:${src.table}`,
        target: `object:${objectType}`,
        sourceColumn: derived ? 'mission_id' : column,
        targetColumn: property,
        transformation: derived ? 'project:mission_cells->MissionCell (key = mission_id || ":" || cell_id)' : `project:${src.table}->${objectType}`,
        timestamp: SEED_TIMESTAMP,
      });
    }
  }
  return edges.concat(CONSUMER_EDGES);
}

/** Governed Action Types bound to the product object types. */
export const ACTIONS: ActionType[] = [
  {
    name: 'AcknowledgeAlert',
    targetObjectType: 'Alert',
    parameters: {
      acknowledgedBy: prop('acknowledgedBy', 'string', true, 'who acknowledges the alert'),
      acknowledgedAt: prop('acknowledgedAt', 'string', true, 'ISO-8601 acknowledgement time'),
    },
    preconditions: ['Alert is open: acknowledgedAt is not set'],
    kind: 'update',
    edits: { acknowledgedBy: 'acknowledgedBy', acknowledgedAt: 'acknowledgedAt' },
    conditions: [{ property: 'acknowledgedAt', op: 'exists', value: false }],
    policy: {
      roles: ['commander', 'operator', 'agent'],
      columns: { acknowledgedBy: ['commander', 'operator', 'agent'], acknowledgedAt: ['commander', 'operator', 'agent'] },
    },
  },
  {
    name: 'SetAircraftQuarantine',
    targetObjectType: 'Aircraft',
    parameters: { quarantined: prop('quarantined', 'boolean', true, 'true holds the aircraft, false clears it') },
    preconditions: ['Aircraft is not lost'],
    kind: 'update',
    edits: { quarantined: 'quarantined' },
    conditions: [{ property: 'state', op: 'ne', value: 'lost' }],
    policy: {
      roles: ['commander', 'operator'],
      row: [{ property: 'state', op: 'ne', value: 'lost' }],
      columns: { quarantined: ['commander', 'operator'] },
    },
  },
  {
    name: 'AssignAircraftToMission',
    targetObjectType: 'Aircraft',
    parameters: { missionId: prop('missionId', 'string', true, 'mission to assign the aircraft to') },
    preconditions: ['Aircraft is docked, charging, ready or in maintenance', 'Aircraft is not quarantined'],
    kind: 'update',
    edits: { missionId: 'missionId' },
    conditions: [{ property: 'state', op: 'in', value: ['docked', 'charging', 'ready', 'maintenance'] }],
    policy: {
      roles: ['commander', 'operator'],
      row: [{ property: 'quarantined', op: 'eq', value: false }],
      columns: { missionId: ['commander', 'operator'] },
    },
  },
  {
    name: 'MarkMissionCellCovered',
    targetObjectType: 'MissionCell',
    parameters: { status: prop('status', 'string', true, 'new cell status (normally "covered")') },
    preconditions: ['Cell is assigned to an aircraft'],
    kind: 'update',
    edits: { status: 'status' },
    conditions: [{ property: 'status', op: 'eq', value: 'assigned' }],
    policy: { roles: ['commander', 'operator'], columns: { status: ['commander', 'operator'] } },
  },
  {
    name: 'OpenAlert',
    targetObjectType: 'Alert',
    parameters: {
      id: prop('id', 'number', true, 'alert id'),
      kind: prop('kind', 'string', true),
      severity: prop('severity', 'string', true, 'info, warning or critical'),
      detail: prop('detail', 'string', true),
      createdAt: prop('createdAt', 'string', true, 'ISO-8601 time'),
    },
    preconditions: [],
    kind: 'create',
    edits: { id: 'id', kind: 'kind', severity: 'severity', detail: 'detail', createdAt: 'createdAt' },
    policy: { roles: ['commander', 'operator'] },
  },
];

export interface SeedResult {
  objectTypes: number;
  linkTypes: number;
  metrics: number;
  lineageEdges: number;
  actions: number;
}

const edgeKey = (e: LineageEdge) =>
  [e.source, e.sourceColumn ?? '', e.target, e.targetColumn ?? '', e.transformation].join('|');

/** Register every product object/link/metric/lineage/action definition. Safe to call repeatedly. */
export function seedOntology(registry: OntologyRegistry): SeedResult {
  for (const obj of OBJECT_TYPES) {
    const existing = registry.getObjectType(obj.name);
    if (!existing || existing.schemaVersion < obj.schemaVersion) registry.registerObjectType(obj);
  }
  for (const link of LINK_TYPES) registry.registerLinkType(link);
  for (const metric of METRICS) registry.registerMetric(metric);
  const seen = new Set(registry.listLineage({ includeDerived: false }).map(edgeKey));
  let added = 0;
  for (const edge of seedLineage()) {
    const key = edgeKey(edge);
    if (seen.has(key)) continue;
    registry.addLineageEdge(edge);
    seen.add(key);
    added++;
  }
  for (const action of ACTIONS) registry.registerActionType(action);
  return {
    objectTypes: OBJECT_TYPES.length,
    linkTypes: LINK_TYPES.length,
    metrics: METRICS.length,
    lineageEdges: added,
    actions: ACTIONS.length,
  };
}

export interface ProjectionResult {
  objects: number;
  links: number;
  linksAdded: number;
  linksRemoved: number;
  objectsRemoved: number;
}

const compact = (values: Record<string, unknown>): ObjectValues => {
  const out: ObjectValues = {};
  for (const [k, v] of Object.entries(values)) if (v !== undefined && v !== null) out[k] = v;
  return out;
};

const cellKey = (missionId: string, cellId: number | bigint) => `${missionId}:${cellId}`;

/**
 * Copy the product tables into ontology instances and sync the derived link instances.
 * Objects are upserted by primary key; link instances of the seeded link types are brought to
 * exactly the set implied by the product rows (stale links are removed first, so a re-projection
 * after a product change never trips a cardinality check).
 */
export function projectProductData(db: DB, registry: OntologyRegistry): ProjectionResult {
  const ids: Record<string, Set<string>> = {};
  const mark = (objectType: string, id: string) => {
    (ids[objectType] ??= new Set()).add(id);
  };
  let objects = 0;
  const put = (objectType: string, values: ObjectValues) => {
    const id = registry.upsertObject(objectType, values);
    mark(objectType, id);
    objects++;
  };

  for (const r of all(db, 'SELECT * FROM stations ORDER BY id')) {
    put('Station', compact({
      id: r.id, callsign: r.callsign, kind: r.kind, lat: r.lat, lon: r.lon, bayCount: r.bay_count,
      status: r.status, firmware: r.firmware, lastSeenAt: r.last_seen_at, createdAt: r.created_at,
    }));
  }
  const aircraftRows = all(db, 'SELECT * FROM aircraft ORDER BY id');
  for (const r of aircraftRows) {
    put('Aircraft', compact({
      id: r.id, serial: r.serial, stationId: r.station_id, bay: r.bay, state: r.state, batteryPct: r.battery_pct,
      cycleCount: r.cycle_count, healthPct: r.health_pct, firmware: r.firmware, missionId: r.mission_id,
      quarantined: !!r.quarantined, lastSeenAt: r.last_seen_at, createdAt: r.created_at,
    }));
  }
  for (const r of all(db, 'SELECT * FROM missions ORDER BY id')) {
    put('Mission', compact({
      id: r.id, name: r.name, status: r.status, stationId: r.station_id, minAltM: r.min_alt_m, maxAltM: r.max_alt_m,
      maxDurationS: r.max_duration_s, cellSizeM: r.cell_size_m, h3Resolution: r.h3_res, requestedAircraft: r.requested_aircraft,
      createdBy: r.created_by, approvedBy: r.approved_by, createdAt: r.created_at, approvedAt: r.approved_at,
      startedAt: r.started_at, endedAt: r.ended_at,
    }));
  }
  const cellRows = all(db, 'SELECT * FROM mission_cells ORDER BY mission_id, cell_id');
  for (const r of cellRows) {
    put('MissionCell', compact({
      key: cellKey(r.mission_id, r.cell_id), missionId: r.mission_id, cellIndex: Number(r.cell_id), h3: r.h3,
      lon: r.lon, lat: r.lat, status: r.status, aircraftId: r.aircraft_id,
    }));
  }
  const alertRows = all(db, 'SELECT * FROM alerts ORDER BY id');
  for (const r of alertRows) {
    put('Alert', compact({
      id: Number(r.id), kind: r.kind, severity: r.severity, aircraftId: r.aircraft_id, missionId: r.mission_id,
      stationId: r.station_id, detail: r.detail, createdAt: r.created_at, acknowledgedBy: r.acknowledged_by,
      acknowledgedAt: r.acknowledged_at,
    }));
  }
  const taskRows = all(db, 'SELECT * FROM survey_tasks ORDER BY id');
  for (const r of taskRows) {
    put('SurveyTask', compact({
      id: r.id, externalId: r.external_id, source: r.source, kind: r.kind, missionId: r.mission_id,
      stationId: r.station_id, note: r.note, createdBy: r.created_by, createdAt: r.created_at,
    }));
  }
  for (const r of all(db, 'SELECT * FROM firmware_releases ORDER BY id')) {
    put('FirmwareRelease', compact({
      id: r.id, target: r.target, version: r.version, sha256: r.sha256, attestedBy: r.attested_by, createdAt: r.created_at,
    }));
  }
  const captureRows = all(db, 'SELECT * FROM captures ORDER BY id');
  for (const r of captureRows) {
    put('Capture', compact({
      id: r.id, aircraftId: r.aircraft_id, stationId: r.station_id, missionId: r.mission_id, uri: r.uri,
      sha256: r.sha256, bytes: Number(r.bytes), createdAt: r.created_at,
    }));
  }
  const mapRows = all(db, 'SELECT * FROM occupancy_maps ORDER BY id');
  for (const r of mapRows) {
    put('OccupancyMap', compact({
      id: r.id, name: r.name, missionId: r.mission_id, stationId: r.station_id, originLat: r.origin_lat,
      originLon: r.origin_lon, originAltM: r.origin_alt_m, resolutionM: r.resolution_m, createdAt: r.created_at,
    }));
  }

  // Prune ontology copies whose product row no longer exists (links go with them).
  let objectsRemoved = 0;
  for (const typeName of Object.keys(ids)) {
    for (const id of registry.listObjectIds(typeName)) {
      if (!ids[typeName].has(id) && registry.deleteObject(typeName, id)) objectsRemoved++;
    }
  }

  // Desired link instances derived from the product rows.
  const desired: Record<string, [string, string][]> = {};
  const want = (link: string, sourceId: unknown, targetId: unknown) => {
    if (sourceId === null || sourceId === undefined || targetId === null || targetId === undefined) return;
    const linkType = LINK_TYPES.find((l) => l.name === link)!;
    const s = String(sourceId), t = String(targetId);
    if (!ids[linkType.sourceType]?.has(s) || !ids[linkType.targetType]?.has(t)) return;
    (desired[link] ??= []).push([s, t]);
  };
  for (const r of aircraftRows) {
    want('StationHostsAircraft', r.station_id, r.id);
    want('MissionFliesAircraft', r.mission_id, r.id);
  }
  for (const r of all(db, 'SELECT id, station_id FROM missions')) want('StationRunsMission', r.station_id, r.id);
  for (const r of cellRows) {
    const key = cellKey(r.mission_id, r.cell_id);
    want('MissionContainsCell', r.mission_id, key);
    want('AircraftCoversCell', r.aircraft_id, key);
  }
  for (const r of alertRows) {
    want('AlertAboutAircraft', r.id, r.aircraft_id);
    want('AlertOnMission', r.id, r.mission_id);
  }
  for (const r of taskRows) want('SurveyTaskRequestsMission', r.id, r.mission_id);
  for (const r of captureRows) {
    want('CaptureFromAircraft', r.id, r.aircraft_id);
    want('CaptureInMission', r.id, r.mission_id);
  }
  for (const r of mapRows) {
    want('MapForMission', r.id, r.mission_id);
    want('MapAtStation', r.id, r.station_id);
  }

  // Sync each seeded link type to the desired set: removals first so cardinality never trips.
  let links = 0, linksAdded = 0, linksRemoved = 0;
  for (const link of LINK_TYPES) {
    const wantSet = new Set((desired[link.name] ?? []).map(([s, t]) => `${s}\u0000${t}`));
    const haveSet = new Set<string>();
    for (const cur of registry.listLinkInstances(link.name)) {
      const k = `${cur.sourceId}\u0000${cur.targetId}`;
      haveSet.add(k);
      if (!wantSet.has(k)) {
        registry.unlinkObjects(link.name, cur.sourceId, cur.targetId);
        linksRemoved++;
      }
    }
    for (const [s, t] of desired[link.name] ?? []) {
      if (haveSet.has(`${s}\u0000${t}`)) continue;
      registry.linkObjects(link.name, s, t);
      linksAdded++;
    }
    links += wantSet.size;
  }
  return { objects, links, linksAdded, linksRemoved, objectsRemoved };
}
