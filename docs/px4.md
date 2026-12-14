# PX4 / MAVLink

Flower™ stations keep receiving signed commands exactly as before. When `FP_PX4_ENABLED=1`, this process also speaks [MAVLink v2](https://mavlink.io) to PX4 vehicles and turns those same commands into autopilot actions. The bridge does not approve missions, does not skip the two-person rule, and does not ack a command on the Flower's behalf.

PX4-Autopilot is **not** in this repo. The pin is [integrations/px4/PX4.json](../integrations/px4/PX4.json) (`v1.18.0`). Clone that tag when you want SITL. The BSD-3-Clause text is [integrations/px4/PX4-BSD-3-Clause.txt](../integrations/px4/PX4-BSD-3-Clause.txt). Listing it here does not mean the PX4 developers endorse Infinitum Corporation.

## Why this is not a pymavlink or MAVSDK dependency

This service is TypeScript and already refuses GPL-family code. `pymavlink` and `node-mavlink` are LGPL, so they are not installed. MAVSDK is BSD-3-Clause, the same family as PX4, but it has no Node binding; adding it would mean a second runtime. `src/px4/mavlink.ts` is an original codec for the published v2 frame layout and the handful of common-dialect messages the bridge uses (heartbeat, global position, system status, command long/ack, mission upload). No PX4, MAVSDK, or pymavlink source is copied in.

## What gets sent

Only a station command that `verifyCommand()` accepts (signature, key id, station, counter, expiry) can become MAVLink, and only for an aircraft with a link. The plan lives in `src/px4/plan.ts`.

| Signed command | Aircraft must be | PX4 actions |
|---|---|---|
| `launch` | `launching` on an **active** mission | set home to the Flower's lat/lon, arm (`param2 = 0`, never force-arm), takeoff at `minAltM` |
| `task` | `launching` or `airborne`, and that launch was sent | upload assigned cell centres as waypoints at `minAltM`, then `AUTO.MISSION` |
| `return`, `recall` | `returning` | RTL |
| `abort` | `returning` | land |

Aborting a `recalling` mission sends `abort` to every aircraft still returning, so it lands them instead of letting the RTL finish. Aborting an `active` mission leaves an aircraft that is already returning on its own on RTL.

Waypoints outside the approved area or inside a no-go zone reject the task. More than 200 waypoints rejects it rather than truncating. A command is attempted once. A missing ack is recorded as `px4.command_rejected` and is not retried, so a lost answer cannot double-arm.

The mission and aircraft are checked again before arm, takeoff, upload and mission start. If an abort, recall, return or lost report arrived while the bridge was waiting on the vehicle, the remaining steps are dropped, recorded as `px4.command_rejected` and raised as a `command_rejected` alert. A step already sent cannot be taken back; the queued `return`, `recall` or `abort` is what acts on it.

Positions from a linked vehicle go through `ingestTelemetry`. No-go entry and battery under 25% still send the aircraft home and issue `return`, which is what produces RTL. Bench GPS does not mark an aircraft airborne: that happens after the launch command was sent and the relative altitude is at least 1 m.

There is no HTTP route that accepts raw MAVLink or an arbitrary command id. `POST /v1/px4/command` is not a route. Agent keys can read `/v1/px4` and cannot create or delete links.

## Run against PX4 SITL

PX4's POSIX init sends the offboard stream **to** `14540 + instance` and listens on `14580 + instance` (`ROMFS/px4fmu_common/init.d-posix/px4-rc.mavlink` in v1.18). The bridge listens on the remote port, which is the same shape MAVSDK uses (`udp://:14540`).

```bash
# PX4, outside this repo
git clone --branch v1.18.0 --depth 1 https://github.com/PX4/PX4-Autopilot.git
cd PX4-Autopilot
git submodule update --init --recursive
make px4_sitl sihsim_quadx

# instance 0 → remote port 14540, instance 1 → 14541
PX4_SYS_AUTOSTART=10040 PX4_SIM_MODEL=sihsim_quadx ./build/px4_sitl_default/bin/px4 -i 0
PX4_SYS_AUTOSTART=10040 PX4_SIM_MODEL=sihsim_quadx ./build/px4_sitl_default/bin/px4 -i 1
```

`10040` is the v1.18 "QuadrotorX SITL for SIH" airframe (`ROMFS/.../airframes/10040_sihsim_quadx`). SIH does not need Gazebo. Put the Flower™ station on the simulator origin (`SIH_LOC_LAT0` / `SIH_LOC_LON0`, or the Gazebo origin if you use that instead). Launch also sends `MAV_CMD_DO_SET_HOME` to the station coordinate so RTL aims at the Flower; the simulated GPS position still starts wherever the sim started.

In this repo:

```bash
FP_PX4_ENABLED=1 npm start
```

As an operator, after the aircraft exist:

```bash
curl -s -X POST localhost:8080/v1/px4/links -H "x-api-key: $OP" \
  -H 'content-type: application/json' \
  -d '{"aircraftId":"<uuid>","endpoint":"udpin://127.0.0.1:14540","systemId":1}'
curl -s -X POST localhost:8080/v1/px4/links -H "x-api-key: $OP" \
  -H 'content-type: application/json' \
  -d '{"aircraftId":"<uuid-2>","endpoint":"udpin://127.0.0.1:14541","systemId":1}'
```

Separate UDP ports are the swarm. Each SITL instance defaults to system id 1; the port tells them apart. Share one port only when every link on it has its own `systemId` (`MAV_SYS_ID` on the vehicle). `GET /v1/px4` shows whether a heartbeat has been seen.

Then use the normal mission flow: draft, submit, a **different** commander approves, an operator launches. The bridge does nothing until that launch command exists and verifies.

`udpout://127.0.0.1:14580` dials instance 0's local offboard port instead of listening. Anything that is not loopback is rejected unless the process was started with `FP_PX4_ALLOW_REMOTE=1`. That flag is not a field on the request.

## Limits

- MAVLink 2 packet signing is not checked. PX4 v1.18 can sign. Keep links on loopback until signing is reviewed.
- `COMMAND_LONG` latitudes are IEEE-754 floats (about a metre). Home and waypoints use that.
- This is not a clearance to fly. The command signature design still needs a crypto review before any flight use, and so does this link.
- Removing a link stops further MAVLink. It does not itself RTL; recall, return or abort still do that through the mission API.
