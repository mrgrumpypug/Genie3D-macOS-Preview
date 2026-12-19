export interface GeometryPacket {
  positions: Float32Array;
  indices: Uint32Array;
  uvs?: Float32Array;
  groups: { start: number; count: number; materialIndex: number }[];
}

export interface FluidSample {
  point: [number, number, number];
  radius: number;
  // A miss or depth discontinuity starts a new piece, never a long bridge.
  breakBefore: boolean;
}

export type FluidCommand =
  | { type: 'init'; geometry: GeometryPacket; segments: number; preserveUVs: boolean; interiorMaterial: number }
  | { type: 'cut'; samples: FluidSample[] }
  | { type: 'finish' };

export interface FluidResult {
  geometry?: GeometryPacket;
  elapsedMs: number;
  triangles: number;
}
