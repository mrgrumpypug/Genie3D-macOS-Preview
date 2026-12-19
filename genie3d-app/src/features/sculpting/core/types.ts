import * as THREE from 'three';

export interface EraserStrokeParams {
  point: THREE.Vector3;
  previousPoint?: THREE.Vector3;
  radius: number;
  normal?: THREE.Vector3;
}

export interface IEraserEngine {
  readonly id: string;
  readonly name: string;

  init(mesh: THREE.Mesh): Promise<void>;
  applyStroke(params: EraserStrokeParams): Promise<THREE.BufferGeometry>;
  finalize(): Promise<THREE.BufferGeometry>;
  dispose(): void;
}
