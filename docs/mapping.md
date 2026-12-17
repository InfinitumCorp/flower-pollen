# LiDAR and sonar mapping

POLLEN™ aircraft and DAEMON airframes report 3D LiDAR and ultrasonic ranges through the Flower™ station that owns them. This service turns those frames into one occupancy map, an obstacle advisory, and a feed the ODIN° command picture and the >_ARGUS Observe layer can ingest.

Mapping is navigation. It does not approve a mission, arm an aircraft, change aircraft state, or task an engagement. The two-person mission rule is unchanged.

## Pipeline

```
LiDAR frame (Livox / Ouster / Velodyne / cartesian)
        │  decode to sensor-frame points (+X forward, +Y left, +Z up)
        ▼
optional ICP  ── previous sweep is the target; small frame-to-frame motion
        │
        ▼
sonar rig  ── range gate, jump reject, median; a closer return is kept
        │
        ▼
occupancy octree (log-odds, ray casting) ── one map per survey, fused across aircraft
        │
        ├── PCD / PLY export of occupied voxel centres
        ├── landing / close-quarters advisory (not a command)
        └── feeds
              ├── ODIN ExternalReport batch  (position + neutral contact)
              ├── ARGUS observation records
              └── map-layer document (no ODIN route for this yet)
```

Sensor frame is +X forward, +Y left, +Z up. The map frame is local ENU: +X east, +Y north, +Z up, metres from the map origin. Yaw is radians, counter-clockwise from east.

### Drivers

`src/mapping/lidar.ts` is the driver interface. Livox frames are already cartesian. Ouster and Velodyne frames are spherical (`azimuthRad`, `elevationRad`, `rangeM` or `rangeMm`). A non-positive range is a no-return and is dropped.

### Occupancy

`OccupancyOctree` stores leaf log-odds and pushes an occupied value up to ancestor cells so a coarse query still sees the obstacle. A hit adds 2, a miss subtracts 0.4, clamped to [-2, 3.5]. One hit stays occupied through a few grazing misses. The ray marks free space along its length and occupied at the endpoint. The sensor's own cell is left unknown. A point query loads only the 2x2x2 block around the point; export, feeds and landing site load only occupied voxels. LiDAR and sonar ingest load only the voxels inside the box around the sensor and the ray ends; fuse loads the source's occupied voxels and the destination voxels inside the box around them.

This follows the published log-odds idea (a hit and a miss as evidence). The octomap library is not a dependency and none of its source is included.

### Registration

`icp()` is point-to-point ICP. The rigid step is a 3×3 SVD (Jacobi) of the cross-covariance, which is the Kabsch / Horn absolute-orientation solve. It converges when the motion is inside about one sweep voxel of the previous cloud, which is the frame-to-frame case. When `pointToPlane` is set (registration turns it on), a last translation step minimises Astrobee's point-to-plane residual `n · (source + t − target)`. That locks a floor or a wall along its normal; sliding along the surface stays with the point-to-point step. `splitFeatures()` labels edge and planar points from local curvature the way LOAM separates features. Pass a planar subset yourself when a single face is what you want to match; a corner needs the edges as well, so ingest runs ICP on the whole cloud.

### Sonar and avoidance

A rig is any number of beams. Each return is rejected outside `[minRangeM, maxRangeM]` or when it jumps more than 4 m from the last accepted range. Otherwise it joins a short window. The value written into the map is the median of that window, unless the new sample is closer than the median — a landing beam that just got near is not smoothed back into clear air.

`selectLandingSite()` fits a plane to each patch of the occupancy surface. Slope is the tilt of that plane, roughness is the RMS residual, relief is the peak-to-peak height. A patch over the limits is not offered. The result is an advisory (`GET /v1/maps/:id/landing-site`). Ingenuity and ALHAT flight code were not available under a license this repository can copy, so this selector is original.

`advise()` reads the filtered ranges:

| Condition | Advisory |
|---|---|
| Downward beam (elevation ≤ −1 rad) ≤ 1.5 m | landing `abort` |
| Downward beam ≤ 3 m | landing `hold` |
| Any beam ≤ 1.2 m | close-quarters `stop` |
| Any beam ≤ 3 m | close-quarters `slow` |

The advisory is labelled `advisoryOnly`. A `stop` or landing `abort` raises one open `obstacle_proximity` warning. The aircraft is not sent home and the mission is not aborted.

### Fusion

`POST /v1/maps/:id/fuse` copies occupied cells from another map into this one, shifting by the origin difference. Occupied evidence is never cleared by the other map. Free space is not copied, so a second aircraft cannot erase a wall. A source voxel larger than the destination's fills every destination cell it overlaps, so an obstacle never shrinks in a finer map. A fuse that would fill more than 500,000 cells this way is refused with `400`; fuse into a coarser map instead.

## HTTP

| Method | Path | Who |
|---|---|---|
| POST | `/v1/maps` | commander, operator, station (bound to its Flower™) |
| GET | `/v1/maps`, `/v1/maps/:id` | readers, including `agent` |
| GET | `/v1/maps/:id/voxels`, `/query`, `/export?format=pcd\|ply` | readers |
| GET | `/v1/maps/:id/feeds` | readers. The bundle below, not a command |
| GET | `/v1/maps/:id/avoidance/:aircraftId` | readers |
| POST | `/v1/maps/:id/lidar` | commander, operator, station |
| POST | `/v1/maps/:id/sonar` | commander, operator, station |
| POST | `/v1/maps/:id/fuse` | commander, operator |
| POST | `/v1/maps/:id/publish` | commander, operator |

A station key only sees and writes maps bound to its Flower™. An `agent` key can read maps, feeds, and advisories. It cannot create a map, ingest, fuse, or publish.

Ray casting runs on the same thread as the safety sweep, so LiDAR ingest is bounded. A frame whose rays cross more than 1,500,000 voxels is refused with `400` before any work; send fewer points or use a coarser `resolutionM`. A map already holding 2,000,000 voxels answers `409` to further LiDAR frames; start a new map. Sonar ingest and its obstacle advisory keep working on a full map.

LiDAR body (up to 4000 points):

```json
{
  "aircraftId": "...",
  "sensorId": "mid360",
  "vendor": "livox",
  "register": false,
  "pose": { "x": 0, "y": 0, "z": 0, "yaw": 0 },
  "points": [{ "x": 5, "y": 0, "z": 0 }]
}
```

`vendor` `ouster` or `velodyne` uses `returns` instead of `points`. `register: true` runs ICP against that aircraft's previous sweep.

## ODIN° and >_ARGUS

Live reports enter ODIN° Command Core at `POST /api/feeds/json` with `{"reports":[...]}`. Each report is an `ExternalReport`: `source`, `kind`, `lat`, `lon`, `detail`, and optional `callsign`, `confidence` (0..1), `affiliation` (`friendly` | `neutral` | `unknown`), `sourceRef`, `time`. Detail is at most 280 characters. With `ODIN_FEED_TOKEN` set, the request needs `Authorization: Bearer <token>`.

This service sends only two kinds:

* `position` for each aircraft that has reported a pose. `callsign` is the POLLEN™ serial. ODIN updates an own asset only when that callsign already exists on the picture. Confidence 0.9, affiliation `friendly`.
* `contact` for each occupied cluster (2 m cells, at most 40). Affiliation `neutral`, confidence 0.85. At that confidence ODIN settles the stated affiliation, so the cluster becomes a neutral track and does **not** open an unknown-contact decision. A decision is what would later need a commander. Terrain must not create one.

Nothing in the batch is `casevac-request`, `resupply-request`, or `comms-degraded`. Those kinds raise decision points on their own. Publish does not call ODIN's decide or approve routes.

ARGUS observations use the columns the reference dataset loader accepts: `detection_id`, `sensor`, `timestamp`, `lat`, `lon`, `alt_m`, `velocity_mps`, `heading_deg`, `raw_class`, `confidence`, `spectrum_anomaly`, `is_potential_threat`. Obstacles are `raw_class: "unknown"` with both flags false, so the tracker does not mark a threat and the fusion engine does not file a defense alert. The reference tracker confirms a track after two hits (`min_hits`). Publishing twice, or two sensors on the same cluster, is what confirms it. The canonical code is `InfinitumCorp/argus-military-reference`. `argus-odin-reference` is the older short copy and is not the contract.

The exercise backend `InfinitumCorp/odin` stores field notes and a scripted picture. It does not ingest `ExternalReport`. The live gate is `odin-command-core`.

### What ODIN does not accept yet

`ExternalReport` is one lat/lon. It cannot carry a voxel grid. The map layer is a separate document:

```json
{ "schema": "infinitum.pollen.map-layer.v1", "frame": "ENU", "origin": {}, "occupied": [] }
```

`GET /v1/maps/:id/feeds` always returns it. `POST /v1/maps/:id/publish` posts it only when `FP_ODIN_MAP_URL` is set. Command Core has no such route. Adding `POST /api/feeds/map` (or a `map-layer` kind that does not enter the contact correlator) is an ODIN-side change. Until then, the picture shows clustered neutral contacts, not the octree.

ARGUS has no HTTP server in the reference repo. `FP_ARGUS_OBSERVE_URL` is the deployment's adapter. The body is `{"observations":[...]}`. The JSONL loader can also read the same records with no ARGUS code change.

| Env | |
|---|---|
| `FP_ODIN_FEED_URL` | Full URL of `POST /api/feeds/json`. Unset: publish stores the bundle and does not call out |
| `FP_ODIN_FEED_TOKEN` | Bearer token (`ODIN_FEED_TOKEN` on the command core) |
| `FP_ARGUS_OBSERVE_URL` | Adapter that accepts ARGUS observation records |
| `FP_ARGUS_OBSERVE_TOKEN` | Bearer token for that adapter. `FP_ODIN_FEED_TOKEN` is never sent to it |
| `FP_ODIN_MAP_URL` | Optional. Only if ODIN grows a map-layer route |

A failed call is `delivery: "failed"` on the publish response. The bundle is still stored. Retry with another publish. Delivery does not roll the mission back or forward.

## Sensor check-in and CCSDS

A LiDAR frame with fewer than eight points, or a sonar frame with no accepted return, is a missed check-in. The countdown is the cFS Health and Safety rule: reset on a healthy sample, decrement on a miss, one `sensor_fault` advisory when it reaches zero. The aircraft is not reset and the mission is not aborted. A later healthy sample rearms the countdown.

`GET /v1/maps/:id/ccsds` frames a short map summary as a CCSDS space-packet telemetry primary header (cFE layout, command bit clear).

`GET /v1/maps/:id/mcap` writes that same bundle as one unindexed MCAP file (Anduril `mcap-rs` record layout, Apache-2.0). It is a local download. The Anduril Lattice SDK is not a dependency: its license forbids redistribution and derivative works. `integrations/conjure/flower-pollen.yml` describes the read-only map routes in Palantir Conjure YAML (Apache-2.0) and has no approve or launch endpoint.

Sources, paths, commits, and licenses are in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) under "Ported algorithms".

## What was reviewed and not ported

| Source | License | Why it stayed out |
|---|---|---|
| github.com/spacex (11 public repos) | mixed, several none | Kernels, a foosball table, Minecraft, Nagios. No mapping, sonar, or GNC. |
| NeoGeographyToolkit/StereoPipeline (`pc_align`) | Apache-2.0 | C++ tool on top of the same ICP problem this service already solves. Not vendored. |
| nasa/astrobee graph VIO, FPFH RANSAC | Apache-2.0 | Bound to PCL, GTSAM, and Ceres. |
| nasa/fprime, nasa/cFS, nasa/cFE (beyond the packet header) | Apache-2.0 | Flight executive and component framework. The Node service is not an FSW runtime. |
| nasa/nos3 | no SPDX license | Skipped. |
| esa/pykep | MPL-2.0 | Not in the allowed set. Interplanetary, not a local occupancy map. |
| CS-SI/Orekit | Apache-2.0 | Java orbit propagation. Does not help an ENU voxel map. |
| AVSLab/basilisk | ISC | Simulation framework. No single kernel was small enough to port into this service. |
| Ingenuity flight software, ALHAT hazard code | not public, or export-controlled | Not copied. The landing-site advisory above is original. |

## Tests

`test/mapping.test.ts` uses synthetic corners, spherical frames, and sonar windows. `test/mapping-api.test.ts` drives the HTTP API and checks that a landing abort leaves the aircraft docked and the mission unapproved. `test/odin-integration.test.ts` runs a local stand-in of the feed gate and an ARGUS two-hit tracker. The stand-in checks the published field rules. It is not a copy of either repository.

## Tesla public code

The public `teslamotors` organisation (20 repositories at the time of this work) has no LiDAR, sonar, ultrasonic ranging, point-cloud, octree, or ICP code. `fleet-telemetry` (Apache-2.0) streams vehicle signals. `vehicle-command` (Apache-2.0) is the design reference already noted for signed commands; no code was taken from it. Nothing from Tesla was copied, so there is no Tesla license header to retain.

Open3D, PCL, and octomap were not added. This process runs TypeScript directly and does not ship a native build. The registration, octree, and filters in `src/mapping/` are original.
