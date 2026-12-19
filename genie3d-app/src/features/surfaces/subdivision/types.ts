import type { Vec3 } from '../types';

export interface SubdivisionDocument {
  version: 2; representation: 'catmull-clark'; id: string; revision: number;
  points: Vec3[]; faces: number[][]; vertex_ids: string[]; face_ids: string[];
  creases: { edge: [number, number]; sharpness: number }[]; pins: number[];
  features: unknown[];
  calibration: { unit: 'model' | 'mm' | 'cm' | 'm' | 'in'; scale: number };
  evaluator: { name: 'OpenSubdiv'; revision: string; boundary: 'edge-only'; crease: 'uniform'; isolation: 4 };
}
export interface SubdivisionBasis {
  controls: number; topology_key: string; evaluator_revision: string; resolution: number; grid: boolean;
  topology: Pick<SubdivisionDocument, 'faces' | 'creases' | 'evaluator' | 'vertex_ids' | 'face_ids'>;
  offsets: number[]; indices: number[]; weights: number[]; du: number[]; dv: number[];
}
export interface SubdivisionLayout {
  triangles: number[]; wire: number[];
  edges: { vertices: [number, number]; rows: number[]; face: number }[];
}
export interface SubdivisionBuffers {
  positions: Float32Array; normals: Float32Array; wire: Float32Array; cage: Float32Array;
  precisePositions: Float64Array;
}
