# Flower™ & POLLEN™ release 0.2.0

Fleet operations backend for Flower™ launch and recharge stations and the POLLEN™ wide-area ISR swarm. This release is the service operators run. It does not fly an aircraft by itself, and it has no weapon capability.

## What ships

| Area | What an operator can do |
|---|---|
| Build | `npm run check` typechecks and runs the test suite. Node 24+ runs the TypeScript directly. There is no separate transpile step. |
| Package | `docker compose up --build` or `docker build -t flower-pollen .`. State is the `/data` volume. |
| Flower | Stations heartbeat, charge and ready aircraft, and take signed commands. Readiness ranks each bay `fly` / `charge` / `inspect` / `in_maintenance`. |
| POLLEN | Missions plan an H3 survey, launch only after a second commander approves, and replan when an aircraft returns. |
| ARGUS tasking | `POST /v1/tasking` accepts a `survey` request and creates a **draft** mission. The same `externalId` returns that draft again. |
| ODIN reporting | Map publish still sends neutral obstacle contacts. `POST /v1/reports/odin` sends ownship `position` reports for Flower callsigns and POLLEN serials. |
| PX4 / MAVLink | Unchanged. Off unless `FP_PX4_ENABLED=1`. The bridge still runs only after `verifyCommand()` accepts a signed station command. |
| LiDAR / sonar | Unchanged. Occupancy, advisories, PCD/PLY, CCSDS, and MCAP. An advisory does not send an aircraft home. |

`GET /health` is still `{ ok, service }` so existing liveness probes stay valid. `GET /v1/release` (any authenticated role) returns the version and which integrations are configured. It returns booleans, not URLs or tokens.

## Human approval

Accepting an ARGUS survey task does not submit, approve, or launch. The author of the draft cannot approve it. Launch still requires an approved mission, an online Flower, and launch-ready aircraft. Agent keys can read tasks and the ODIN preview. They cannot accept a task, publish a report, approve, or launch.

Task status (`POST /v1/tasking/:id/notify`) posts `infinitum.pollen.survey-task-status.v1` to `FP_ARGUS_TASK_STATUS_URL` when that variable is set. The request body cannot choose the URL. The document sets `weapons: false` and `autoLaunch: false`. It is not an ARGUS observation and it is not a threat.

Fleet reports use kind `position` only. They do not use `casevac-request`, `resupply-request`, or `comms-degraded`.

## Check before use

```bash
npm ci
npm run check
```

Docker:

```bash
docker compose up --build
# bootstrap commander key is printed once on first start
curl -fsS localhost:8080/health
```

PX4 SITL, map publish, and mTLS are in [px4.md](px4.md), [mapping.md](mapping.md), and [../deploy/pki/README.md](../deploy/pki/README.md).

## Dependencies

`protobufjs` is pinned at 7.6.6 (BSD-3-Clause), which is past GHSA-66ff-xgx4-vchm. `zod` stays on 3.25.76 (MIT). GHSA-mrhx-c7xc-m3w5 is fixed in zod 4, and that major is a different API. Request bodies are capped at 4 MiB, and the collection fields used here have explicit maximums. Moving to zod 4 is not part of this release.

## Still required before flight

- A crypto review of command signatures and of the MAVLink link. MAVLink 2 signing is not checked. Keep PX4 links on loopback until that review.
- ODIN Command Core still has no route for the voxel map layer. The picture gets clustered neutral contacts and ownship positions. `FP_ODIN_MAP_URL` stays unset until that route exists.
- Ownship `position` reports update an ODIN asset only when that callsign already exists on the picture. Flower callsigns and POLLEN serials have to be registered there first.
- Per-session command keys and verification on the aircraft itself are not built.
- This image is one process and one SQLite file. Multi-node Postgres is not in this release.
