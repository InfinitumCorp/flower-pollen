## Ported algorithms

These are not npm packages. Each one is a TypeScript port of a small, permissively licensed piece. The original source is not copied in. No GPL, MPL, or unlicensed code is included. Nothing in this list was marked ITAR or EAR in the public repository.

### nasa/cFE — CCSDS Space Packet primary header

License: Apache-2.0
Repository: https://github.com/nasa/cFE
Paths: `modules/msg/fsw/inc/ccsds_hdr.h`, `modules/msg/fsw/src/cfe_msg_ccsdspri.c`
Commit: `a80ef81915c076bf3f820f06ec860723adb6cd3f`
Port: `src/mapping/ccsds.ts`

Copyright (c) 2023 United States Government as represented by the Administrator of the National Aeronautics and Space Administration. All Rights Reserved.

The port uses the cFE field masks (version, packet type, secondary-header flag, 11-bit APID, segmentation flags, 14-bit sequence count) and the length rule `length word = total octets − 7`. Map packets are telemetry (`command` clear). The Apache-2.0 text is included in this file with the h3-js notice.

### anduril/mcap-rs — MCAP record framing

License: Apache-2.0
Repository: https://github.com/anduril/mcap-rs
Paths: `src/lib.rs` (`MAGIC`), `src/records.rs` (`op`, `Header`, `SchemaHeader`, `Channel`, `MessageHeader`, `Footer`)
Commit: `b4b7de7c18bbaf3e9df3c2a4fdc2aff3a9789734`
Port: `src/mapping/mcap.ts`

Copyright © 2022 Anduril Industries. Licensed under the Apache License, Version 2.0.

The port writes one unindexed JSON message between the MCAP magic bytes. It does not compress or build a summary index. The Lattice SDKs were not used: their license forbids redistribution and derivative works.

### palantir/conjure — observe-only API definition

License: Apache-2.0
Repository: https://github.com/palantir/conjure
Path: `readme.md` (Conjure YAML example and language)
Commit: `e701fe7aae2c25b040ac0b0c9f0c566bc3ab3bb4`
Use: `integrations/conjure/flower-pollen.yml`

The file is a Conjure definition of the read-only map endpoints. The Conjure compiler and generators are not dependencies. Blueprint (Apache-2.0 React UI) was not added; this service has no browser UI.

### nasa/astrobee — point-to-plane residual

License: Apache-2.0
Repository: https://github.com/nasa/astrobee
Paths: `localization/point_cloud_common/src/point_cloud_with_known_correspondences_aligner.cc`, `localization/point_cloud_common/src/utilities.cc`
Commit: `bf43a42d5f89bf0679e51ab25e7a9b7800313e9c`
Port: `pointToPlaneTranslation` in `src/mapping/icp.ts`

Copyright (c) 2017, United States Government, as represented by the Administrator of the National Aeronautics and Space Administration. All rights reserved. The Astrobee platform is licensed under the Apache License, Version 2.0.

The port keeps the point-to-plane residual `n · (source + t − target)` used by Astrobee's `PointToPlaneError`. The Ceres solver, FPFH, and RANSAC initial alignment in that directory are not ported; they depend on PCL, GTSAM, and Ceres.

### nasa/HS — application-monitor check-in countdown

License: Apache-2.0
Repository: https://github.com/nasa/HS
Path: `fsw/src/hs_app_monitor.c` (`HS_AppMon_CheckApp`)
Commit: `99a6c8acdad345e882931bf4082ba85db3cc18d7`
Port: `src/mapping/fdir.ts`

Copyright (c) 2023 United States Government as represented by the Administrator of the National Aeronautics and Space Administration. All Rights Reserved.

A healthy sample resets the countdown to the cycle budget. A miss decrements it. The fault flag is raised once, when the countdown reaches zero. cFS actions that reset the processor or restart an application are not ported. The only result here is a `sensor_fault` advisory.
