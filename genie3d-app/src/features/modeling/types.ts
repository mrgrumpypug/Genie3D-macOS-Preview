export type PrimitiveKind =
  | 'sphere'
  | 'box'
  | 'cylinder'
  | 'capsule'
  | 'cone'
  | 'torus';

export interface SphereParams {
  radius: number;
}

export interface BoxParams {
  width: number;
  height: number;
  depth: number;
  bevel?: number;
}

export interface CylinderParams {
  radiusTop: number;
  radiusBottom: number;
  height: number;
}

export interface CapsuleParams {
  radius: number;
  length: number;
}

export interface ConeParams {
  radius: number;
  height: number;
}

export interface TorusParams {
  majorRadius: number;
  minorRadius: number;
}

export type PrimitiveParams =
  | SphereParams
  | BoxParams
  | CylinderParams
  | CapsuleParams
  | ConeParams
  | TorusParams;

export interface NodeTransform {
  position: [number, number, number];
  rotation: [number, number, number]; // Euler XYZ in radians
  scale: [number, number, number];
}

export interface NodeMaterial {
  color: string;
  roughness: number;
  metalness: number;
  opacity?: number;
}

export type SdfBlendOp =
  | 'union'
  | 'smooth_union'
  | 'subtract'
  | 'smooth_subtract'
  | 'intersect';

export type BooleanOp = 'union' | 'subtract' | 'intersect';

export type SculptBrushKind = 'draw' | 'inflate' | 'smooth' | 'grab' | 'flatten';

export type ModelingToolFamily =
  | null
  | 'select'
  | 'transform'
  | 'add_shape'
  | 'combine'
  | 'sculpt'
  | 'cut'
  | 'repair';

export type TransformMode = 'translate' | 'rotate' | 'scale';
export type AxisConstraint = 'free' | 'x' | 'y' | 'z';
export type CutAxis = 'x' | 'y' | 'z';

export type RepairOperation =
  | 'check'
  | 'weld_normals'
  | 'make_watertight'
  | 'auto_level';

export interface MeshBufferData {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  uvs?: Float32Array;
}

export type SdfOperand =
  | {
      id: string;
      kind: 'primitive';
      primitive: PrimitiveKind;
      params: PrimitiveParams;
      transform: NodeTransform;
    }
  | {
      id: string;
      kind: 'sdf_blend';
      op: SdfBlendOp;
      smoothness: number;
      transform: NodeTransform;
      operands: SdfOperand[];
    };

export interface BaseSceneNode {
  id: string;
  name: string;
  visible: boolean;
  locked?: boolean;
  transform: NodeTransform;
  material: NodeMaterial;
}

export interface ImportedMeshNode extends BaseSceneNode {
  kind: 'imported_mesh';
  sourceUrl: string;
  sourceMeshId?: string;
  hasTexture: boolean;
  uvsInvalidated: boolean;
}

export interface PrimitiveNode extends BaseSceneNode {
  kind: 'primitive';
  primitive: PrimitiveKind;
  params: PrimitiveParams;
  /** Populated if the primitive has been sculpted directly as a triangle mesh. */
  sculptedMesh?: MeshBufferData;
}

export interface SdfBlendNode extends BaseSceneNode {
  kind: 'sdf_blend';
  op: SdfBlendOp;
  smoothness: number;
  operands: SdfOperand[];
  mesh: MeshBufferData;
  uvsInvalidated: true;
  uvInvalidationReason?: string;
}

export interface BooleanResultNode extends BaseSceneNode {
  kind: 'boolean_result';
  op: BooleanOp;
  sourceNames: string[];
  mesh: MeshBufferData;
  uvsInvalidated: boolean;
  uvInvalidationReason?: string;
}

export type SceneNode =
  | ImportedMeshNode
  | PrimitiveNode
  | SdfBlendNode
  | BooleanResultNode;

export interface MeshValidationReport {
  watertight: boolean;
  manifold: boolean;
  nonManifoldEdges: number;
  boundaryEdges: number;
  degenerateFaces: number;
  duplicateFaces: number;
  vertexCount: number;
  triangleCount: number;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  issues: string[];
}

export type GeometryEngineKind =
  | 'tauri-rust'
  | 'worker-sdf'
  | 'manifold-wasm'
  | 'ts-fallback';

export interface GeometryResult {
  mesh: MeshBufferData;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  uvsInvalidated: boolean;
  uvInvalidationReason?: string;
  engine: GeometryEngineKind;
  durationMs: number;
}

export type PendingPreviewOp =
  | {
      kind: 'sdf_combine';
      op: SdfBlendOp;
      smoothness: number;
      targetIds: string[];
    }
  | {
      kind: 'boolean';
      op: BooleanOp;
      targetIds: string[];
    }
  | {
      kind: 'plane_cut';
      axis: CutAxis;
      offset: number;
      flip: boolean;
      targetId: string;
    }
  | {
      kind: 'repair';
      op: RepairOperation;
      targetId: string;
    };

export interface PendingPreview {
  op: PendingPreviewOp;
  mesh: MeshBufferData;
  uvsInvalidated: boolean;
  uvInvalidationReason?: string;
  engine: GeometryEngineKind;
}

export interface SculptHistoryBridge {
  undo: () => boolean | void;
  redo: () => boolean | void;
  canUndo: () => boolean;
  canRedo: () => boolean;
}

export type UndoEntry =
  | {
      kind: 'modeling';
      label: string;
      nodes: SceneNode[];
      selectedNodeIds: string[];
    }
  | {
      kind: 'sculpt_ref';
      label: string;
    };

export interface ModelingSessionState {
  sessionId: string;
  nodes: SceneNode[];
  selectedNodeIds: string[];
  activeTool: ModelingToolFamily;
  transformMode: TransformMode;
  axisConstraint: AxisConstraint;
  snapEnabled: boolean;
  sculptBrush: SculptBrushKind;
  sculptRadius: number;
  sculptStrength: number;
  combineOp: SdfBlendOp;
  combineSmoothness: number;
  cutAxis: CutAxis;
  cutOffset: number;
  cutFlip: boolean;
  pendingPreview: PendingPreview | null;
  validationReport: MeshValidationReport | null;
  isBusy: boolean;
  busyLabel: string | null;
  lastError: string | null;
  history: {
    entries: UndoEntry[];
    index: number;
  };
}

export const SCRATCH_SCENE_ID = 'scratch-scene';
export const TUTORIAL_SCENE_ID = 'tutorial-demo-model';

export function createDefaultTransform(): NodeTransform {
  return {
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
  };
}

export function createDefaultMaterial(): NodeMaterial {
  return {
    color: '#cbd5e1',
    roughness: 0.45,
    metalness: 0.1,
    opacity: 1,
  };
}

export function defaultPrimitiveParams(kind: PrimitiveKind): PrimitiveParams {
  switch (kind) {
    case 'sphere':
      return { radius: 0.45 };
    case 'box':
      return { width: 0.75, height: 0.75, depth: 0.75, bevel: 0.02 };
    case 'cylinder':
      return { radiusTop: 0.35, radiusBottom: 0.35, height: 0.85 };
    case 'capsule':
      return { radius: 0.28, length: 0.55 };
    case 'cone':
      return { radius: 0.4, height: 0.85 };
    case 'torus':
      return { majorRadius: 0.42, minorRadius: 0.14 };
  }
}
