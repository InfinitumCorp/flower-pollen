/** ASCII PCD (v0.7) and PLY writers for occupied voxel centres. */

import type { Vec3 } from './geom.ts';

export interface ExportPoint extends Vec3 {
  intensity: number;
}

const line = (p: ExportPoint) => `${p.x.toFixed(4)} ${p.y.toFixed(4)} ${p.z.toFixed(4)} ${p.intensity.toFixed(4)}`;

export function toPcd(points: ExportPoint[]): string {
  const body = points.map(line).join('\n');
  return [
    '# .PCD v0.7 - Point Cloud Data file format',
    'VERSION 0.7',
    'FIELDS x y z intensity',
    'SIZE 4 4 4 4',
    'TYPE F F F F',
    'COUNT 1 1 1 1',
    `WIDTH ${points.length}`,
    'HEIGHT 1',
    'VIEWPOINT 0 0 0 1 0 0 0',
    `POINTS ${points.length}`,
    'DATA ascii',
    body,
    '',
  ].join('\n');
}

export function toPly(points: ExportPoint[]): string {
  const body = points.map(line).join('\n');
  return [
    'ply',
    'format ascii 1.0',
    `element vertex ${points.length}`,
    'property float x',
    'property float y',
    'property float z',
    'property float intensity',
    'end_header',
    body,
    '',
  ].join('\n');
}
