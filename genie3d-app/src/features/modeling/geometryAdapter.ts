import { invoke } from '@tauri-apps/api/core';
import type {
  BooleanOp,
  CutAxis,
  GeometryResult,
  MeshBufferData,
  MeshValidationReport,
  RepairOperation,
  SdfBlendOp,
  SdfOperand,
} from './types';
import { computeMeshBounds } from './scenePersistence';

export interface SerializedMeshBuffer {
  positions: number[];
  normals: number[];
  indices: number[];
  uvs?: number[];
}

export interface NativeMeshPayload {
  positions: number[];
  normals: number[];
  indices: number[];
  uvs?: number[];
  boundsMin?: [number, number, number];
  boundsMax?: [number, number, number];
  bounds_min?: [number, number, number];
  bounds_max?: [number, number, number];
  uvsInvalidated?: boolean;
  uvs_invalidated?: boolean;
  uvInvalidationReason?: string;
  uv_invalidation_reason?: string;
}

export interface SdfEngineAdapter {
  evaluateSdf(
    operands: SdfOperand[],
    op: SdfBlendOp,
    smoothness: number,
    quality: 'preview' | 'final',
    signal?: AbortSignal
  ): Promise<GeometryResult>;
  previewSdfCombine(
    operands: SdfOperand[],
    op: SdfBlendOp,
    smoothness: number,
    signal?: AbortSignal
  ): Promise<GeometryResult>;
}

export interface BooleanEngineAdapter {
  booleanOp(
    op: BooleanOp,
    meshA: MeshBufferData,
    meshB: MeshBufferData,
    signal?: AbortSignal
  ): Promise<GeometryResult>;
  planeCut(
    mesh: MeshBufferData,
    axis: CutAxis,
    offset: number,
    flip: boolean,
    signal?: AbortSignal
  ): Promise<GeometryResult>;
}

export interface RepairEngineAdapter {
  validateMesh(
    mesh: MeshBufferData,
    signal?: AbortSignal
  ): Promise<MeshValidationReport>;
  repairMesh(
    mesh: MeshBufferData,
    op: Exclude<RepairOperation, 'check'>,
    signal?: AbortSignal
  ): Promise<GeometryResult>;
}

export function isTauriModelingAvailable(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function serializeMeshBuffer(mesh: MeshBufferData): SerializedMeshBuffer {
  return {
    positions: Array.from(mesh.positions),
    normals: Array.from(mesh.normals),
    indices: Array.from(mesh.indices),
    uvs: mesh.uvs ? Array.from(mesh.uvs) : undefined,
  };
}

export function deserializeMeshBuffer(payload: NativeMeshPayload): MeshBufferData {
  return {
    positions: new Float32Array(payload.positions),
    normals: new Float32Array(payload.normals),
    indices: new Uint32Array(payload.indices),
    uvs: payload.uvs ? new Float32Array(payload.uvs) : undefined,
  };
}

function toGeometryResult(
  payload: NativeMeshPayload,
  engine: GeometryResult['engine'],
  durationMs: number,
  defaultUvsInvalidated = false,
  defaultReason?: string
): GeometryResult {
  const mesh = deserializeMeshBuffer(payload);
  const computed = computeMeshBounds(mesh.positions);
  return {
    mesh,
    boundsMin: payload.boundsMin ?? payload.bounds_min ?? computed.boundsMin,
    boundsMax: payload.boundsMax ?? payload.bounds_max ?? computed.boundsMax,
    uvsInvalidated: payload.uvsInvalidated ?? payload.uvs_invalidated ?? defaultUvsInvalidated,
    uvInvalidationReason:
      payload.uvInvalidationReason ?? payload.uv_invalidation_reason ?? defaultReason,
    engine,
    durationMs,
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Geometry operation cancelled', 'AbortError');
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

const channelTokens = new Map<string, number>();

function nextChannelToken(channel: string): number {
  const next = (channelTokens.get(channel) ?? 0) + 1;
  channelTokens.set(channel, next);
  return next;
}

function assertLatestToken(channel: string, token: number, signal?: AbortSignal): void {
  throwIfAborted(signal);
  if (channelTokens.get(channel) !== token) {
    throw new DOMException('Superseded by newer geometry request', 'AbortError');
  }
}

export const geometryAdapter = {
  cancelChannel(channel: 'sdf' | 'boolean' | 'plane_cut' | 'validate' | 'repair'): void {
    nextChannelToken(channel);
  },

  async evaluateSdf(
    operands: SdfOperand[],
    op: SdfBlendOp,
    smoothness: number,
    quality: 'preview' | 'final',
    signal?: AbortSignal
  ): Promise<GeometryResult> {
    const token = nextChannelToken('sdf');
    throwIfAborted(signal);
    const t0 = performance.now();

    if (isTauriModelingAvailable()) {
      const payload = await invoke<NativeMeshPayload>('sdf_evaluate_mesh', {
        operands,
        op,
        smoothness,
        quality,
      });
      assertLatestToken('sdf', token, signal);
      return toGeometryResult(
        payload,
        'tauri-rust',
        performance.now() - t0,
        true,
        'SDF surface extraction generates new topology without original UVs.'
      );
    }

    const mod = (await import('./engines/sdfEngine')) as unknown as {
      sdfEngine: SdfEngineAdapter;
    };
    const result = await mod.sdfEngine.evaluateSdf(operands, op, smoothness, quality, signal);
    assertLatestToken('sdf', token, signal);
    return result;
  },

  async previewSdfCombine(
    operands: SdfOperand[],
    op: SdfBlendOp,
    smoothness: number,
    signal?: AbortSignal
  ): Promise<GeometryResult> {
    const token = nextChannelToken('sdf');
    throwIfAborted(signal);
    const t0 = performance.now();

    if (isTauriModelingAvailable()) {
      const payload = await invoke<NativeMeshPayload>('sdf_preview_combine', {
        operands,
        op,
        smoothness,
      });
      assertLatestToken('sdf', token, signal);
      return toGeometryResult(
        payload,
        'tauri-rust',
        performance.now() - t0,
        true,
        'SDF preview generates new topology without original UVs.'
      );
    }

    const mod = (await import('./engines/sdfEngine')) as unknown as {
      sdfEngine: SdfEngineAdapter;
    };
    const result = await mod.sdfEngine.previewSdfCombine(operands, op, smoothness, signal);
    assertLatestToken('sdf', token, signal);
    return result;
  },

  async booleanOp(
    op: BooleanOp,
    meshA: MeshBufferData,
    meshB: MeshBufferData,
    signal?: AbortSignal
  ): Promise<GeometryResult> {
    const token = nextChannelToken('boolean');
    throwIfAborted(signal);
    const t0 = performance.now();

    if (isTauriModelingAvailable()) {
      const payload = await invoke<NativeMeshPayload>('geom_boolean_op', {
        op,
        meshA: serializeMeshBuffer(meshA),
        meshB: serializeMeshBuffer(meshB),
      });
      assertLatestToken('boolean', token, signal);
      return toGeometryResult(
        payload,
        'tauri-rust',
        performance.now() - t0,
        true,
        'Solid Boolean operation alters mesh topology and invalidates original UVs.'
      );
    }

    const mod = (await import('./engines/booleanEngine')) as unknown as {
      booleanEngine: BooleanEngineAdapter;
    };
    const result = await mod.booleanEngine.booleanOp(op, meshA, meshB, signal);
    assertLatestToken('boolean', token, signal);
    return result;
  },

  async planeCut(
    mesh: MeshBufferData,
    axis: CutAxis,
    offset: number,
    flip: boolean,
    signal?: AbortSignal
  ): Promise<GeometryResult> {
    const token = nextChannelToken('plane_cut');
    throwIfAborted(signal);
    const t0 = performance.now();

    if (isTauriModelingAvailable()) {
      const payload = await invoke<NativeMeshPayload>('geom_plane_cut', {
        mesh: serializeMeshBuffer(mesh),
        axis,
        offset,
        flip,
      });
      assertLatestToken('plane_cut', token, signal);
      return toGeometryResult(
        payload,
        'tauri-rust',
        performance.now() - t0,
        true,
        'Plane cut modifies mesh topology and invalidates UVs along the cut.'
      );
    }

    const mod = (await import('./engines/booleanEngine')) as unknown as {
      booleanEngine: BooleanEngineAdapter;
    };
    const result = await mod.booleanEngine.planeCut(mesh, axis, offset, flip, signal);
    assertLatestToken('plane_cut', token, signal);
    return result;
  },

  async validateMesh(
    mesh: MeshBufferData,
    signal?: AbortSignal
  ): Promise<MeshValidationReport> {
    const token = nextChannelToken('validate');
    throwIfAborted(signal);

    if (isTauriModelingAvailable()) {
      const report = await invoke<MeshValidationReport>('geom_validate_mesh', {
        mesh: serializeMeshBuffer(mesh),
      });
      assertLatestToken('validate', token, signal);
      return report;
    }

    const mod = (await import('./engines/repairEngine')) as unknown as {
      repairEngine: RepairEngineAdapter;
    };
    const report = await mod.repairEngine.validateMesh(mesh, signal);
    assertLatestToken('validate', token, signal);
    return report;
  },

  async repairMesh(
    mesh: MeshBufferData,
    op: Exclude<RepairOperation, 'check'>,
    signal?: AbortSignal
  ): Promise<GeometryResult> {
    const token = nextChannelToken('repair');
    throwIfAborted(signal);
    const t0 = performance.now();

    if (isTauriModelingAvailable()) {
      const payload = await invoke<NativeMeshPayload>('geom_repair_mesh', {
        mesh: serializeMeshBuffer(mesh),
        op,
      });
      assertLatestToken('repair', token, signal);
      return toGeometryResult(payload, 'tauri-rust', performance.now() - t0);
    }

    const mod = (await import('./engines/repairEngine')) as unknown as {
      repairEngine: RepairEngineAdapter;
    };
    const result = await mod.repairEngine.repairMesh(mesh, op, signal);
    assertLatestToken('repair', token, signal);
    return result;
  },
};
