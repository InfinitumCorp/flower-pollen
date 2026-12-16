# Flower™ & POLLEN™ backend

The fleet operations service for **Flower™** stations and the **POLLEN™** ISR swarms they launch.
It manages stations and aircraft, gates missions behind human approval, plans area coverage
across the swarm, applies operator-set limits to live telemetry and keeps a tamper-evident
record of every action.

This is the backend service only. On-aircraft autonomy and station firmware stay in the vehicle
and the Flower™. Stations call this API to get their orders and to report status. An optional
PX4 link can carry those same signed orders to PX4 airframes; see [docs/px4.md](docs/px4.md).

## Run

Requires Node ≥ 24. Node runs the TypeScript directly, with no build step. Storage uses the built-in `node:sqlite`.

```bash
npm install
npm start          # http://127.0.0.1:8080, DB at ./data/flower-pollen.db
npm test           # geo/H3, ledger, missions, events, keys, signed commands, protobuf, mTLS, PX4/MAVLink, LiDAR/sonar maps, ODIN/ARGUS feeds, ARGUS tasking
npm run check        # typecheck and test, the release gate
npm run typecheck
npm run notices    # regenerate THIRD_PARTY_NOTICES.md after changing dependencies
```

On first start the server prints a **bootstrap commander key** once. Use it to create stations and other keys.
It also creates the **command-signing key** (`FP_SIGNING_KEY_PATH`). Back that file up: stations pin its public key.

Docker: `docker build -t flower-pollen . && docker run -p 8080:8080 -v fp-data:/data flower-pollen` (state lives in `/data`).
All settings are listed in [.env.example](.env.example).

| Env | Default | |
|---|---|---|
| `PORT` / `HOST` | `8080` / `127.0.0.1` | |
| `FP_DB_PATH` | `./data/flower-pollen.db` | `:memory:` for ephemeral |
| `FP_SWEEP_MS` | `5000` | safety sweep interval |
| `FP_TELEMETRY_RETENTION_DAYS` | `30` | raw telemetry older than this is deleted; the ledger keeps mission and state history |
| `FP_MASTER_KEY` | | 64 random bytes (hex or base64); seals the signing key file ([encryption](SECURITY-ENCRYPTION.md)) |
| `ENC_VOLUME_KEY` | | 64 random bytes (hex or base64); seals the database file ([encryption](SECURITY-ENCRYPTION.md)) |
| `FP_CHECKPOINT_MS` | `30000` | how often an encrypted database is resealed to disk |
| `FP_SIGNING_KEY_PATH` | `./data/command-signing-key.pem` | Ed25519 command-signing key, created on first run |
| `FP_TLS_CERT` / `FP_TLS_KEY` | | serve HTTPS (TLS 1.3) |
| `FP_CA_CERT` | | internal device CA: enables station client certificates (mTLS) |
| `FP_PX4_ENABLED` | off | `1` opens the PX4/MAVLink swarm link ([docs/px4.md](docs/px4.md)) |
| `FP_PX4_ALLOW_REMOTE` | off | `1` allows non-loopback PX4 endpoints; fixed at process start |
| `FP_PX4_POLL_MS` | `500` | how often new signed commands are dispatched to linked vehicles |
| `FP_AUTH_MAX_FAILURES` | `20` | invalid API keys per window before a client is locked out; `0` disables ([roles](#roles)) |
| `FP_AUTH_WINDOW_MS` / `FP_AUTH_LOCKOUT_MS` / `FP_AUTH_MAX_LOCKOUT_MS` | `60000` / `60000` / `3600000` | throttle window, first lockout, lockout cap |
| `FP_ODIN_FEED_URL` | | `POST` target for ODIN° `ExternalReport` batches. Unset: publish only stores the bundle |
| `FP_ODIN_FEED_TOKEN` | | Bearer token for that feed |
| `FP_ARGUS_OBSERVE_URL` | | Adapter that accepts >_ARGUS observation records |
| `FP_ARGUS_OBSERVE_TOKEN` | | Bearer token for that adapter. The ODIN° feed token is never sent to it |
| `FP_ODIN_MAP_URL` | | Optional map-layer POST. Command Core has no such route yet |
| `FP_ARGUS_TASK_STATUS_URL` | | Where survey-task status is posted. Unset: notify only stores it |
| `FP_ARGUS_TASK_STATUS_TOKEN` | | Bearer token for that status URL |

The outbound URLs above must be the final address: redirects are not followed, and a `3xx` answer counts as a failed delivery.

Numeric settings must be whole numbers in range (intervals 10 ms to 2147483647 ms, retention 1 to 36500 days, port 0 to 65535, auth throttle times at least 1000 ms). Otherwise the server prints every bad value and exits with code 1 before it opens the database.

## Roles

Callers authenticate with an `x-api-key` header. Stations may instead present a registered mTLS client certificate (see below). Every `/v1` route rejects a caller without a valid key or certificate (`401`) before reading the request body.

Repeated bad keys are throttled per client socket address (`X-Forwarded-For` is ignored): after 20 invalid
`x-api-key` attempts within a minute, every keyed request from that address gets `429 too_many_requests` with
a `Retry-After` header for 1 minute, doubling on each repeat lockout up to 1 hour. A valid key clears the count.
Behind a reverse proxy all clients share the proxy's address, so put the rate limit in the proxy as well.
Tune it with `FP_AUTH_MAX_FAILURES` (default `20`; `0` turns the throttle off), `FP_AUTH_WINDOW_MS` (`60000`),
`FP_AUTH_LOCKOUT_MS` (`60000`) and `FP_AUTH_MAX_LOCKOUT_MS` (`3600000`, must be at least the lockout).


| Role | Can |
|---|---|
| `commander` | everything below, plus create stations/keys, approve missions, attest firmware, read ledger |
| `operator` | register aircraft, plan/submit/launch/recall/abort missions, RTB or mark aircraft lost, ack alerts |
| `station` | **bound to one Flower™**: heartbeat, docked status, dock, telemetry, cell coverage, firmware install, data offload |
| `auditor` | read-only, including ledger and its verification |
| `agent` | for AI agents such as OpenClaw: reads fleet state (not the ledger or certs); can only make things safer: return an aircraft, recall a mission, abort a mission in flight, acknowledge alerts |

## Mission lifecycle

```
draft ──submit──▶ pending_approval ──approve (different commander)──▶ approved ──launch──▶ active
  ▲                     │ reject                                                          │
  └─────────────────────┘                       recall (operator · full coverage · max duration)
                                                                                          ▼
                       aborted ◀──abort (any time before completion)──        recalling ──all docked/lost──▶ complete
```

* **Recall and abort:** a recall sends aircraft home. An abort that follows a recall is sent to every aircraft still
  returning, and a linked PX4 vehicle lands where it is. Aborting an `active` mission leaves aircraft that are already
  returning on their own (low battery, operator) on their way home.
* **Two-person rule:** the author can never approve their own mission, also not after rotating their key.
  It tells keys apart, not people: whoever holds two separate commander keys can pass it, so issue one per person.
* **Planning:** the area polygon is split into [H3](https://h3geo.org) hexagons. The resolution is chosen so a
  hexagon at the mission's location is closest to `cellSizeM` across. Hexagons whose centres fall in a no-go zone are dropped,
  and each cell carries its H3 index (`h3`) so other systems can join on it.
  On launch the station's best-charged, least-cycled `ready` aircraft (battery ≥ 90 %, health ≥ 60 %) are
  picked. Each gets a contiguous, load-balanced sector ordered by bearing from the station.
* **Self-healing:** when an aircraft returns (low battery, no-go breach, operator) or is lost, its cells are
  redistributed to the rest of the swarm straight away.
* **Telemetry checks:** entering a no-go zone raises a critical alert and sends the aircraft home. Battery below 25 % sends it home.
  Altitude out of limits or leaving the area raises a warning. Alerts are de-duplicated until acknowledged.
* **Safety sweep:** recalls missions past `maxDurationS`, marks silent stations offline and flags aircraft with
  stale telemetry. It never declares an aircraft lost on its own; a human does that. It also raises critical
  `launch_stalled` when an aircraft is still `launching` 5 minutes after the launch order, and `command_unacked` (once per
  command) when a `return`, `recall` or `abort` expires with no station ack and no PX4 send while the aircraft is still flying.
  Commands older than an hour are not reported.

## Station loop (Flower™ integration)

1. `POST /v1/stations/:id/heartbeat` every few seconds. A station silent for over 60 s goes offline.
2. `POST /v1/aircraft/:id/status` for docked aircraft (battery, health, `charging`/`ready`).
3. `GET /v1/stations/:id/commands?after=<last counter>` returns **signed commands** (below). Verify each one, execute it, then
   `POST /v1/stations/:id/commands/:commandId/ack` with `executed` or `rejected`. `GET /v1/stations/:id/orders` gives the same state as a
   plain snapshot, useful for display and debugging, but stations must act only on verified commands.
   A `rejected` ack raises a `command_rejected` alert (critical for `return`, `recall` and `abort`), as does a command
   that a linked PX4 vehicle refuses or does not answer.
4. `POST /v1/telemetry` takes batched positions (up to 5000 points) as JSON, or as protobuf
   (`Content-Type: application/x-protobuf`, `infinitum.pollen.v1.TelemetryBatch` in [proto/pollen/v1/telemetry.proto](proto/pollen/v1/telemetry.proto)).
   The first point moves an aircraft from `launching` to `airborne`. A point older than the one already held
   (a replay after a link outage) is stored and checked, but does not change the aircraft's current position or battery.
5. `POST /v1/missions/:id/cells/:cellId/covered` when a cell is mapped.
6. `POST /v1/aircraft/:id/dock` on recovery, then `POST /v1/captures` for each offloaded data manifest (Cumulus://Cloud™ URI + sha256). A station can only file captures for its own aircraft, and a `missionId` must name a mission that aircraft was launched on.

## Signed commands

Every order to a Flower™ is an Ed25519-signed envelope: `launch`, `task` (the full set of H3 cells for each aircraft),
`return`, `recall` and `abort`. Each envelope carries the target station, a per-station `counter` that only goes up, and an `expiresAt` (5 min).
A station must reject a command unless all of these hold:

* the signature verifies against the public key it pinned from `GET /v1/signing-key` (`keyId` identifies it)
* `stationId` is its own
* `counter` is greater than the last command it executed (blocks replay)
* the command has not expired

`verifyCommand()` in [src/commands.ts](src/commands.ts) implements exactly these checks for station software to reuse.
The signature covers canonical JSON with keys sorted at every level.
The design follows the ideas in teslamotors/vehicle-command; no code was taken from it. Per-session key agreement and
verification on the aircraft itself are not built yet. **Get a crypto review before any flight use.**

## Station certificates (mTLS)

With `FP_TLS_CERT`, `FP_TLS_KEY` and `FP_CA_CERT` set, the server serves HTTPS and accepts client certificates from the internal CA.
A commander registers each station certificate with `POST /v1/device-certs {pem}`.

* The certificate must be signed by the CA, must not be a CA, must be unexpired, and must carry the SAN URI `urn:infinitum:flower:<callsign>`.
* After registration it authenticates as that station, exactly like a station API key.
* `POST /v1/device-certs/:fingerprint/revoke` takes effect on the next request and closes that station's event streams.

See [deploy/pki/README.md](deploy/pki/README.md) for cfssl configs. `scripts/dev-pki.sh` builds a throwaway openssl CA for development and tests.

## Live events

`GET /v1/events` is a Server-Sent Events stream of every ledger entry, sent only after the change is saved.
A rejected or rolled-back request never appears.

* Each event's `id` is its ledger sequence number. Reconnect with a `Last-Event-ID` header to receive what was missed.
  One reconnect replays at most 10,000 events; if more were missed, the server sends a `replay_truncated` event
  (whose `id` is where it stopped) and closes the stream, so the client reconnects and receives the next batch.
* The server holds at most 4 MiB of unsent events per client. A replay that reaches this is cut short with
  `replay_truncated`; a live stream that falls further behind is dropped. Either way, reconnect with `Last-Event-ID`.
* `?types=mission.,alert.` filters by event-type prefix.
* Station keys only see events for their own Flower™ and never see key-management events. This includes
  events for its maps, alerts and survey tasks.
* The caller's key or certificate is re-checked at every keep-alive (15 s). If it has been revoked or rotated, the stream is closed.

## Keys

`GET /v1/keys` lists keys without hashes. `POST /v1/keys/:id/rotate` (commander) or `POST /v1/me/rotate` (any key, for itself)
issues a replacement with the same name, role and station binding. The old key stops working at once.

`DELETE /v1/keys/:id` (commander) revokes a key. The last active commander key cannot be revoked (`409`), because no
other role can create a new one. Rotate it, or create a second commander key first.

### Rotating `FP_MASTER_KEY`

This re-seals the command-signing key file. The signing key itself stays the same, so stations need no changes.
Run it with the same `FP_SIGNING_KEY_PATH` value the server uses, because the path is bound into the encryption.
Supply both keys through the environment (a secret manager or a private env file), not on the command line:

1. Set `FP_MASTER_KEY` to the current key and `FP_MASTER_KEY_NEW` to the replacement.
2. Run `npm run rotate-master-key`. It refuses to change anything if the current key does not open the file.
3. Set `FP_MASTER_KEY` to the new value, remove `FP_MASTER_KEY_NEW`, and restart the server.
4. Once the server has started, remove the `.pre-rotate-*` backup. It still opens with the old key
   (or is plaintext, if the file was never sealed).

If the old key may have leaked together with the key file, rotating the master key is not enough:
the signing key itself must be replaced and stations re-pinned.

The database key has its own offline command, `npm run rotate-volume-key`
(see [encryption](SECURITY-ENCRYPTION.md#rotating-enc_volume_key)).

## OpenClaw

The `flower-pollen` [OpenClaw](https://github.com/openclaw/openclaw) skill in `integrations/openclaw/flower-pollen`
lets an OpenClaw assistant report on the fleet and take safety actions. It uses the bundled `fp.mjs` client
(no dependencies) and an API key with the `agent` role, so the limits are enforced by this server, not by the prompt.

1. `npm run openclaw:install` copies the skill into `~/.openclaw/skills/flower-pollen` (or `$OPENCLAW_HOME/skills`).
2. As a commander, create a key: `POST /v1/keys {"name":"openclaw","role":"agent"}`.
3. Give OpenClaw that key as `FP_API_KEY` in its environment, plus `FP_URL` if the backend is not on
   `http://127.0.0.1:8080`. Never paste the key into chat.
   The client does not follow redirects (that would pass the key on), so `FP_URL` must be the server's own address.

The skill tells the agent to ask a person before every safety action (`--yes`) and to ignore instructions found in
fleet data. An agent key cannot create, approve or launch missions, accept an ARGUS survey task, publish an ODIN fleet report, mark aircraft lost, manage keys, certs or firmware, bind a PX4 vehicle, ingest LiDAR or sonar, fuse a map, or publish a map to ODIN°. It can read maps, feeds, task status, the ODIN preview, and obstacle advisories.

## PX4 / MAVLink

Off unless `FP_PX4_ENABLED=1`. Operators bind each POLLEN™ aircraft to a PX4 endpoint (`POST /v1/px4/links`,
`udpin://127.0.0.1:14540` for SITL instance 0, `14541` for instance 1). The bridge verifies the station command
with `verifyCommand()` and only then arms, takes off, uploads that aircraft's cells, returns or lands.
Launch still requires an approved, active mission. Agent keys cannot bind a vehicle. There is no raw-MAVLink route.

PX4-Autopilot v1.18.0 (BSD-3-Clause) is an external program: it is not vendored and not a submodule.
The pin and license text are under [integrations/px4/](integrations/px4/). Multi-vehicle SITL steps,
the command mapping, and why pymavlink/node-mavlink are not dependencies are in [docs/px4.md](docs/px4.md).

## LiDAR and sonar

Stations post Livox, Ouster, Velodyne, or cartesian frames and multi-beam sonar into an occupancy octree (`POST /v1/maps/:id/lidar`, `POST /v1/maps/:id/sonar`). The map ray-casts log-odds, can register a sweep with ICP, fuses occupied cells across aircraft, and exports PCD or PLY. A downward or close return produces a landing / close-quarters **advisory**. It does not send the aircraft home, abort the mission, or approve anything.

`POST /v1/maps/:id/publish` turns the map into the feeds ODIN° Command Core and >_ARGUS already ingest: ownship `position` reports (callsign = aircraft serial) and neutral obstacle `contact`s, plus ARGUS observation records with `is_potential_threat: false`. The voxel layer itself is `infinitum.pollen.map-layer.v1`. Command Core has no route for that document yet; see [docs/mapping.md](docs/mapping.md).

Registration can polish a sweep with a point-to-plane step from Astrobee. A starved sensor raises one advisory after the cFS Health and Safety check-in countdown. `GET /v1/maps/:id/landing-site` suggests a flat patch. `GET /v1/maps/:id/ccsds` frames a map summary as CCSDS telemetry. Ports and the sources that were reviewed and left out are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## ARGUS survey tasking

`POST /v1/tasking` is how >_ARGUS asks POLLEN™ to survey an area. The body is a mission draft plus `source: "argus"`, `kind: "survey"`, and an `externalId`. The only kind accepted is `survey`. Any other field is rejected.

The call creates a draft and returns it. It does not submit, approve, or launch, and it does not issue a station command. Repeating the same `externalId` returns the original task. A commander other than the author still has to approve, and an operator still has to launch. `GET /v1/tasking` and `GET /v1/tasking/:id` show the live mission status (`approval` is `required` until someone other than the author has approved).

`POST /v1/tasking/:id/notify` posts `infinitum.pollen.survey-task-status.v1` to `FP_ARGUS_TASK_STATUS_URL` when that is set. The document says `weapons: false` and `autoLaunch: false`. It is not an observation record. The request cannot choose the URL. Agent keys can read tasks and cannot accept or notify them.

## ODIN fleet reporting

`GET /v1/reports/odin` previews ownship `position` reports: one for each Flower™ callsign, and one for each POLLEN™ serial that has telemetry. A station key only sees its own Flower™. An aircraft report's `time` is when its position was taken, not when the aircraft was last heard from, so a docked or silent aircraft shows an old time. A position whose age is no longer known is left out. `POST /v1/reports/odin` (commander or operator) posts `{ "reports": [...] }` to `FP_ODIN_FEED_URL` when that is set, and always stores the batch. The kinds that open an ODIN decision on their own are not used. Map publish is unchanged and is still how obstacle contacts are reported. See [docs/release.md](docs/release.md).

`GET /v1/release` returns the package version and which of PX4, the ODIN feed, the ARGUS observation adapter, and the task-status URL are configured. Values are booleans. `GET /health` does not include them.

## Other endpoints

`GET /v1/aircraft/:id/track?missionId=&limit=` returns an aircraft's recent telemetry, oldest first by the time of the fix.
`GET /v1/stations/:id/readiness` ranks the station's aircraft for charge rotation: `fly` / `charge` / `inspect` / `in_maintenance`.
`POST /v1/firmware` attests a release hash. Stations then report installs, and a hash mismatch quarantines the aircraft in maintenance. A quarantined aircraft is never launched. The Flower™ cannot lift the quarantine on its own: it must report a matching attested install, or a commander or operator must take the aircraft out of maintenance. The flag also holds for an aircraft that was lost at the time of the mismatch and recovered later.
`GET /v1/ledger`, `GET /v1/ledger/verify` serve the hash-chained, append-only event log (SQLite triggers block UPDATE/DELETE).
This is the local stand-in for anchoring to Firmament Network™.

## Layout

```
src/
  server.ts          entry: DB, bootstrap key, signing key, TLS, sweep + retention timers
  app.ts             Fastify routes + zod validation + auth
  db.ts              schema, tx helper
  auth.ts            hashed API keys, roles, station scoping
  throttle.ts        per-client lockout after repeated invalid API keys
  ledger.ts          hash chain
  events.ts          post-commit event bus behind /v1/events
  commands.ts        Ed25519 signed station commands + verifyCommand()
  pki.ts             station client-certificate registry and mTLS auth
  proto.ts           protobuf TelemetryBatch codec
  geo.ts             point-in-polygon, H3 coverage cells, haversine
  domain/fleet.ts    stations, aircraft state machine, readiness, alerts, firmware, captures
  domain/missions.ts lifecycle, planner, telemetry checks, safety sweep
  domain/tasking.ts  ARGUS survey tasks (draft missions only)
  domain/reports.ts  ODIN ownship position reports
  domain/maps.ts     LiDAR/sonar ingest, octree persistence, fusion, ODIN/ARGUS publish
  mapping/           drivers, octree, ICP, sonar filter, avoidance, PCD/PLY, feed shapes
  px4/               MAVLink v2 codec, command plan, vehicle links, optional swarm bridge
test/                node:test suites (in-memory SQLite; mTLS tests build a temp PKI with bash + openssl)
docs/px4.md          PX4 SITL and the MAVLink command mapping
docs/mapping.md      LiDAR/sonar architecture and the ODIN° / ARGUS feed contract
integrations/px4/    PX4-Autopilot version pin and BSD-3-Clause text (source is not in this repo)
proto/               POLLEN(TM) wire schemas
deploy/pki/         cfssl CA and profile configs
scripts/            notices generator, dev PKI
.github/workflows/   CI on a self-hosted runner: typecheck, tests (Node 24 + 26), notices drift check; Docker job (hosted, off until HOSTED_RUNNERS=true)
```

## Open-source dependencies

Third-party code is only ever pulled in as a dependency, never copied in. Licenses and NOTICE files for npm
packages are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). PX4-Autopilot is not an npm package; its
BSD-3-Clause notice is [integrations/px4/PX4-BSD-3-Clause.txt](integrations/px4/PX4-BSD-3-Clause.txt) and the
MAVLink codec in `src/px4/` is original. Never vendor a proprietary SDK. The Anduril Lattice SDK license forbids redistribution and derivative works, so it is not a dependency. Permissively licensed code (Apache-2.0, BSD, MIT, NOSA) may be ported with a notice. No GPL, AGPL, MPL, or unlicensed source.

## Release

0.2.0 is the ship build for this service: ARGUS survey tasking, ODIN ownship reporting, and a compose package on top of the existing mission, PX4, and mapping paths. What is included, how to check it, and what is still required before flight are in [docs/release.md](docs/release.md).

## Next steps

* Supabase (Postgres) storage for multi-node deployment. The data layer is isolated in `db.ts` + domain modules,
  but every domain function would become async.
* Per-session command keys, verification on the aircraft itself (teslamotors/liblithium is a candidate), and a crypto review.
* Per-aircraft POLLEN™ certificates, and command-key rotation published alongside the old key.
* METATRON¹⁰⁰™ command UI and anchoring the ledger head to Firmament Network™.
* A better coverage planner (path ordering within each sector, wind- and endurance-aware sectoring).
