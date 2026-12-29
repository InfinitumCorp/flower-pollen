# Unity Ontology

The Unity Ontology is the service's governed semantic layer over the Flower™ product data. It gives every object type, relationship, metric, lineage edge and write action one registered definition, so the HTTP API, the ODIN° / >_ARGUS feeds and the OpenClaw agent tools all read the same model instead of inventing their own.

The ontology is a **governed read model**. It projects product tables into typed objects and link instances, computes metrics with fixed definitions, and executes a small set of audited actions. Ordinary product writes keep using the existing product routes; the ontology never becomes a second source of truth.

## Pieces

| File | Role |
| --- | --- |
| `src/ontology.ts` | `OntologyRegistry`: SQLite-backed definitions, instances, links, metrics, lineage, actions, hash-chained audit |
| `src/ontology-seed.ts` | The product domain: object types, link types, metrics, source columns, lineage, actions, `seedOntology()`, `projectProductData()` |
| `src/ontology-tools.ts` | `ontologyToolDescriptors()`: MCP-style tool descriptors for the ontology routes |
| `src/app.ts` | `/v1/ontology/*` routes and the `ontology_validation_failed` error mapping |
| `src/server.ts` | Opens the registry next to the product DB, seeds it, projects once at boot |

## Object types

Every object type mirrors one product table (`metadata.table`) and is keyed by `id`, except `MissionCell`, keyed by `missionId:cellId`.

| Type | Table | Notes |
| --- | --- | --- |
| `Station` | `stations` | Flower™ station |
| `Aircraft` | `aircraft` | POLLEN™ aircraft / DAEMON airframe |
| `Mission` | `missions` | survey mission |
| `MissionCell` | `mission_cells` | survey cell, key `missionId:cellId` |
| `Alert` | `alerts` | station / aircraft / mission alert |
| `SurveyTask` | `survey_tasks` | inbound ARGUS task request |
| `FirmwareRelease` | `firmware_releases` | signed firmware release |
| `Capture` | `captures` | capture record and checksum |
| `OccupancyMap` | `occupancy_maps` | fused LiDAR / sonar map |

## Link types

Links are typed edges between object instances with a declared cardinality.

| Link | From → To | Cardinality |
| --- | --- | --- |
| `StationHostsAircraft` | Station → Aircraft | one-to-many |
| `StationRunsMission` | Station → Mission | one-to-many |
| `MissionFliesAircraft` | Mission → Aircraft | one-to-one |
| `MissionContainsCell` | Mission → MissionCell | one-to-many |
| `AircraftCoversCell` | Aircraft → MissionCell | one-to-many |
| `AlertAboutAircraft` | Alert → Aircraft | many-to-one |
| `AlertOnMission` | Alert → Mission | many-to-one |
| `SurveyTaskRequestsMission` | SurveyTask → Mission | one-to-one |
| `CaptureFromAircraft` | Capture → Aircraft | many-to-one |
| `CaptureInMission` | Capture → Mission | many-to-one |
| `MapForMission` | OccupancyMap → Mission | many-to-one |
| `MapAtStation` | OccupancyMap → Station | many-to-one |

`projectProductData()` derives link instances from the product rows. Re-projection syncs the graph: stale instances are removed first, then new ones are added, so a one-to-many or one-to-one cardinality never trips while an aircraft moves between stations or missions.

## Metrics

Metrics are named, versioned definitions (`objectType`, `aggregation`, `where`, optional `property`, `groupBy` allow-list) owned by a governance domain. Callers may narrow a query with extra `where` filters, `groupBy` and `limit`, but can never widen the governed filter.

`aircraft_total`, `aircraft_airborne`, `aircraft_avg_battery_pct`, `aircraft_quarantined`, `station_online`, `mission_active`, `mission_cells_covered`, `alerts_open`, `alerts_critical_open`, `capture_bytes_total`.

## Lineage

Stored edges map `table:<table>` → `object:<Type>` per column (including the derived `MissionCell` key), and `object:<Type>` → downstream consumers (`report:odin-fleet-position`, `report:argus-task-status`, `agent:openclaw-fleet-assistant`). Derived edges add `object:<Type>` → `metric:<name>` from metric definitions and `action:<Name>` → `object:<Type>` from action edits.

- **Impact** follows edges downstream from a node (or one field) and lists every reached node with its hop depth.
- **Upstream** walks the same graph backwards, so a metric traces to its object, its column and the source table.

## Actions

Governed write actions are the only way the ontology mutates a projected object. Each declares parameters, preconditions, a policy (allowed roles, row filters, column grants) and a `kind` (`update` or `create`).

`AcknowledgeAlert`, `SetAircraftQuarantine`, `AssignAircraftToMission`, `MarkMissionCellCovered`, `OpenAlert`.

Every attempt returns a status and an audit record:

- `planned` — a dry run; the change is computed and audited but not committed
- `applied` — committed together with its audit entry
- `denied` — role, row policy or column grant refused the actor
- `precondition_failed` — a declared condition on the current object is not met
- `invalid` — missing/unknown parameter, unknown target, duplicate key or a validation failure

Auditors are read-only: they may only call the execute endpoint with `dryRun: true`, which previews any action's plan (skipping only the role and column grants; row policies and preconditions still evaluate).

The audit log is append-only and hash-chained (`prevHash` → `hash`). `GET /v1/ontology/audit/verify` recomputes the chain and reports `{ ok, entries, head }`.

## HTTP API

All routes require an API key. `READERS` roles are commander, operator, station, auditor and agent.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1/ontology` | catalog overview (types, links, metrics, actions) |
| GET | `/v1/ontology/types`, `/types/:name` | object and link type definitions |
| GET | `/v1/ontology/links`, `/links/:name/instances` | link definitions and projected instances |
| GET | `/v1/ontology/metrics` | metric definitions |
| POST | `/v1/ontology/metrics/:name/query` | compute a metric (`groupBy`, `where`, `limit`) |
| POST | `/v1/ontology/objects/:type/search` | filtered, ordered search over projected objects |
| GET | `/v1/ontology/objects/:type/:id` | one projected object |
| GET | `/v1/ontology/objects/:type/:id/neighbors` | adjacent objects (`direction`, `link`) |
| GET | `/v1/ontology/objects/:type/:id/traverse` | bounded multi-hop walk (`maxDepth`, `links`) |
| GET | `/v1/ontology/path` | shortest path between `Type:id` references (`from`, `to`) |
| GET | `/v1/ontology/lineage`, `/lineage/impact`, `/lineage/upstream` | stored + derived lineage, field impact, upstream trace |
| GET | `/v1/ontology/actions` | action definitions |
| POST | `/v1/ontology/actions/:name/execute` | execute or dry-run an action |
| GET | `/v1/ontology/audit`, `/audit/verify` | audit entries and chain verification |
| POST | `/v1/ontology/project` | re-project product tables (commander, operator) |
| GET | `/v1/ontology/tools` | MCP-style tool descriptors |

Undefined object types, links, metrics or actions return `400` with `{ error: "ontology_validation_failed", message, problems }`; unknown object instances return `404`.

## Storage

Definitions, instances, link instances, lineage and audit live in their own SQLite file, `${FP_DB_PATH}.ontology` (override with `FP_ONTOLOGY_PATH`). When the product DB is `:memory:` or `ENC_VOLUME_KEY` is set, the ontology stays in memory and is rebuilt from seed + projection, so nothing lands unsealed on disk. The file uses WAL and `synchronous = NORMAL` because it is rebuildable from the seed and the product tables.

## Freshness of the read model

Any successful non-GET product request (outside `/v1/ontology`) marks the ontology dirty. The next
`/v1/ontology/*` request re-projects the product tables first (lazy and coalesced, no background
thread). `POST /v1/ontology/project` still forces a projection.

## Link-based metric dimensions

`groupBy` on a metric query accepts `LinkType.property` in addition to local properties, for example
`{"groupBy": ["AircraftAtStation.region"]}`. The value is read from the object at the other end of the link.
Only links that relate at most one object to each metric object are allowed (outbound `many-to-one`/`one-to-one`,
or inbound `one-to-many`/`one-to-one`), because a to-many join would double count. Objects with no link form a `null` group.

## Agent tool-call endpoint

`GET /v1/ontology/tools` lists the MCP-style descriptors. `POST /v1/ontology/tools/call` with
`{ "name": "ontology_search_objects", "arguments": { "type": "Aircraft", "where": [...] } }` invokes one by
name: path placeholders (`{type}`, `{id}`, `{name}`) are filled from `arguments`, the rest become the query
string (GET) or JSON body (POST). The call is re-dispatched internally with the caller's own API key, so roles,
row/column policies, dry-run rules and audit behave exactly as on the direct route. The response is
`{ tool, status, result }` with the inner HTTP status (unknown tool: 404, missing path argument: 400).

### MCP tool listing

`GET /v1/ontology/tools?format=mcp` returns the strict MCP `tools/list` shape (`name`, `description`, `inputSchema`); the default response also includes the REST `method` and `path` of each tool.

## Reusing the ontology in other products

The registry (`src/ontology.ts`) has no dependency on the flower-pollen domain. To reuse it elsewhere:

1. Copy `src/ontology.ts` and `src/ontology-tools.ts`; they only need Node and the host app's storage handle.
2. Write a seed module like `src/ontology-seed.ts`: register object types, link types, metrics, lineage edges and actions for that product's tables. Seeding is idempotent, so it is safe to run on every boot.
3. Mount the `/v1/ontology/*` routes in the host API, keeping the host's authentication so RBAC/ABAC policy and the audit log apply unchanged.
4. Expose `GET /v1/ontology/tools?format=mcp` to agents. Descriptors are generated from the registry, so new types and actions appear without agent changes.
5. Keep the product tables as the source of truth. Project rows into ontology objects instead of duplicating them.

## Lifecycle

`OntologyRegistry.close()` releases the underlying store and is idempotent: calling it more than once is safe. Malformed ids, options and endpoints raise `OntologyValidationError` rather than raw `TypeError`.
