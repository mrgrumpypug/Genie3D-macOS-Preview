import * as THREE from 'three';
import Module from 'manifold-3d';
import { invoke } from '@tauri-apps/api/core';
import type { BooleanEngineAdapter, NativeMeshPayload } from '../geometryAdapter';
import {
  deserializeMeshBuffer,
  isTauriModelingAvailable,
  serializeMeshBuffer,
} from '../geometryAdapter';
import {
  bufferGeometryToMeshData,
  computeMeshBounds,
  meshDataToBufferGeometry,
} from '../scenePersistence';
import type { BooleanOp, CutAxis, GeometryResult, MeshBufferData } from '../types';
import {
  bufferGeometryToManifold,
  manifoldToBufferGeometry,
  type ManifoldWasmModule,
} from '../../sculpting/utils/ManifoldUtils';

let wasmPromise: Promise<ManifoldWasmModule> | null = null;

async function getManifoldWasm(): Promise<ManifoldWasmModule> {
  if (!wasmPromise) {
    wasmPromise = (async () => {
      const wasm = (await Module()) as ManifoldWasmModule;
      wasm.setup();
      return wasm;
    })();
  }
  return wasmPromise;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Geometry operation cancelled', 'AbortError');
  }
}

/**
 * Ensures a MeshBufferData is safe for Three.js GLTFExporter / OBJExporter / STLExporter
 * (finite positions, matching normal length, valid triangle indices, valid optional UVs).
 */
export function ensureExportableMeshData(mesh: MeshBufferData): MeshBufferData {
  const vertCount = Math.floor(mesh.positions.length / 3);
  if (vertCount === 0 || mesh.indices.length === 0) {
    throw new Error('Mesh has no geometry to export.');
  }

  for (let i = 0; i < mesh.positions.length; i++) {
    if (!Number.isFinite(mesh.positions[i])) {
      throw new Error('Mesh contains non-finite vertex coordinates.');
    }
  }

  let normals = mesh.normals;
  if (normals.length !== mesh.positions.length) {
    const geo = meshDataToBufferGeometry({
      positions: mesh.positions,
      normals: new Float32Array(0),
      indices: mesh.indices,
    });
    try {
      geo.computeVertexNormals();
      const normAttr = geo.getAttribute('normal');
      normals = new Float32Array(normAttr.array.length);
      for (let i = 0; i < normAttr.array.length; i++) {
        normals[i] = normAttr.array[i] ?? 0;
      }
    } finally {
      geo.dispose();
    }
  }

  const uvs =
    mesh.uvs && mesh.uvs.length === vertCount * 2 ? mesh.uvs : undefined;

  return {
    positions: mesh.positions,
    normals,
    indices: mesh.indices,
    uvs,
  };
}

function toResultFromNative(
  payload: NativeMeshPayload,
  durationMs: number,
  defaultReason: string
): GeometryResult {
  const mesh = ensureExportableMeshData(deserializeMeshBuffer(payload));
  const computed = computeMeshBounds(mesh.positions);
  return {
    mesh,
    boundsMin: payload.boundsMin ?? payload.bounds_min ?? computed.boundsMin,
    boundsMax: payload.boundsMax ?? payload.bounds_max ?? computed.boundsMax,
    uvsInvalidated: payload.uvsInvalidated ?? payload.uvs_invalidated ?? true,
    uvInvalidationReason:
      payload.uvInvalidationReason ?? payload.uv_invalidation_reason ?? defaultReason,
    engine: 'tauri-rust',
    durationMs,
  };
}

export const booleanEngine: BooleanEngineAdapter = {
  async booleanOp(
    op: BooleanOp,
    meshA: MeshBufferData,
    meshB: MeshBufferData,
    signal?: AbortSignal
  ): Promise<GeometryResult> {
    throwIfAborted(signal);
    const t0 = performance.now();
    const reason = 'Solid Boolean operation alters mesh topology and invalidates original UVs.';

    if (isTauriModelingAvailable()) {
      const payload = await invoke<NativeMeshPayload>('geom_boolean_op', {
        op,
        meshA: serializeMeshBuffer(meshA),
        meshB: serializeMeshBuffer(meshB),
      });
      throwIfAborted(signal);
      return toResultFromNative(payload, performance.now() - t0, reason);
    }

    const wasm = await getManifoldWasm();
    throwIfAborted(signal);

    const geoA = meshDataToBufferGeometry(meshA);
    const geoB = meshDataToBufferGeometry(meshB);
    let mA: any = null;
    let mB: any = null;
    let mOut: any = null;
    let outGeo: THREE.BufferGeometry | null = null;

    try {
      mA = bufferGeometryToManifold(wasm, geoA, false);
      mB = bufferGeometryToManifold(wasm, geoB, false);

      if (op === 'union') {
        mOut = wasm.Manifold.union(mA, mB);
      } else if (op === 'subtract') {
        mOut = wasm.Manifold.difference(mA, mB);
      } else if (op === 'intersect') {
        mOut = wasm.Manifold.intersection(mA, mB);
      } else {
        throw new Error(`Unsupported Boolean operation: ${op}`);
      }

      throwIfAborted(signal);
      outGeo = manifoldToBufferGeometry(mOut, false);
      const outData = ensureExportableMeshData(bufferGeometryToMeshData(outGeo));
      const { boundsMin, boundsMax } = computeMeshBounds(outData.positions);

      return {
        mesh: outData,
        boundsMin,
        boundsMax,
        uvsInvalidated: true,
        uvInvalidationReason: reason,
        engine: 'manifold-wasm',
        durationMs: performance.now() - t0,
      };
    } finally {
      geoA.dispose();
      geoB.dispose();
      outGeo?.dispose();
      try {
        mA?.delete();
      } catch {
        // ignore
      }
      try {
        mB?.delete();
      } catch {
        // ignore
      }
      try {
        mOut?.delete();
      } catch {
        // ignore
      }
    }
  },

  async planeCut(
    mesh: MeshBufferData,
    axis: CutAxis,
    offset: number,
    flip: boolean,
    signal?: AbortSignal
  ): Promise<GeometryResult> {
    throwIfAborted(signal);
    const t0 = performance.now();
    const reason = 'Plane cut modifies mesh topology and invalidates UVs along the cut.';

    if (isTauriModelingAvailable()) {
      const payload = await invoke<NativeMeshPayload>('geom_plane_cut', {
        mesh: serializeMeshBuffer(mesh),
        axis,
        offset,
        flip,
      });
      throwIfAborted(signal);
      return toResultFromNative(payload, performance.now() - t0, reason);
    }

    const wasm = await getManifoldWasm();
    throwIfAborted(signal);

    const { boundsMin: bMin, boundsMax: bMax } = computeMeshBounds(mesh.positions);
    const dx = bMax[0] - bMin[0];
    const dy = bMax[1] - bMin[1];
    const dz = bMax[2] - bMin[2];
    const diag = Math.hypot(dx, dy, dz) || 1.0;
    const pad = diag * 2.0 + 10.0;

    const min = [bMin[0] - pad, bMin[1] - pad, bMin[2] - pad];
    const max = [bMax[0] + pad, bMax[1] + pad, bMax[2] + pad];
    const axisIdx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;

    if (!flip) {
      min[axisIdx] = offset;
      if (max[axisIdx] <= min[axisIdx]) max[axisIdx] = min[axisIdx] + pad;
    } else {
      max[axisIdx] = offset;
      if (min[axisIdx] >= max[axisIdx]) min[axisIdx] = max[axisIdx] - pad;
    }

    const size: [number, number, number] = [
      max[0] - min[0],
      max[1] - min[1],
      max[2] - min[2],
    ];
    const center: [number, number, number] = [
      (min[0] + max[0]) * 0.5,
      (min[1] + max[1]) * 0.5,
      (min[2] + max[2]) * 0.5,
    ];

    const geo = meshDataToBufferGeometry(mesh);
    let mMesh: any = null;
    let mCube: any = null;
    let mCutter: any = null;
    let mOut: any = null;
    let outGeo: THREE.BufferGeometry | null = null;

    try {
      mMesh = bufferGeometryToManifold(wasm, geo, false);
      mCube = wasm.Manifold.cube(size, true);
      mCutter = mCube.translate(center);
      mOut = wasm.Manifold.difference(mMesh, mCutter);

      throwIfAborted(signal);
      outGeo = manifoldToBufferGeometry(mOut, false);
      const outData = ensureExportableMeshData(bufferGeometryToMeshData(outGeo));
      const bounds = computeMeshBounds(outData.positions);

      return {
        mesh: outData,
        boundsMin: bounds.boundsMin,
        boundsMax: bounds.boundsMax,
        uvsInvalidated: true,
        uvInvalidationReason: reason,
        engine: 'manifold-wasm',
        durationMs: performance.now() - t0,
      };
    } finally {
      geo.dispose();
      outGeo?.dispose();
      try {
        mMesh?.delete();
      } catch {
        // ignore
      }
      try {
        mCube?.delete();
      } catch {
        // ignore
      }
      try {
        mCutter?.delete();
      } catch {
        // ignore
      }
      try {
        mOut?.delete();
      } catch {
        // ignore
      }
    }
  },
};
