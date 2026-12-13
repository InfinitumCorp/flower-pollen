/**
 * Release identity for Flower(TM) stations and POLLEN(TM) swarms.
 * Version is the package version so the image, the API and the lockfile stay one number.
 * /health stays a cheap liveness probe and does not carry this document.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')) as { version: string };

export const VERSION: string = pkg.version;
export const SERVICE = 'flower-pollen';

export interface ReleaseConfig {
  px4Enabled: boolean;
  odinFeed: boolean;
  argusObserve: boolean;
  argusTaskStatus: boolean;
}

export function releaseView(configured: ReleaseConfig) {
  return {
    service: SERVICE,
    version: VERSION,
    humanApproval: true,
    twoPersonRule: true,
    weapons: false,
    capabilities: {
      flowerStations: true,
      pollenSwarm: true,
      signedCommands: true,
      px4Mavlink: true,
      lidarSonar: true,
      odinReporting: true,
      argusTasking: true,
      argusObservations: true,
    },
    configured,
  };
}
