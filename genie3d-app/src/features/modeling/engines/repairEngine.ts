import { invoke } from '@tauri-apps/api/core';
import type { NativeMeshPayload, RepairEngineAdapter } from '../geometryAdapter';
import {
  deserializeMeshBuffer,
  isTauriModelingAvailable,
  serializeMeshBuffer,
} from '../geometryAdapter';
import { computeMeshBounds, meshDataToBufferGeometry } from '../scenePersistence';
import type {
  GeometryResult,
  MeshBufferData,
  MeshValidationReport,
  RepairOperation,
} from '../types';
import { validateWatertightTopology } from '../../sculpting/utils/WatertightValidator';
import { ensureExportableMeshData } from './booleanEngine';

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Geometry operation cancelled', 'AbortError');
  }
}

function countDuplicateFaces(indices: Uint32Array): number {
  const seen = new Set<string>();
  let dupes = 0;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i];
    const b = indices[i + 1];
    const c = indices[i + 2];
    const tri = [a, b, c].sort((x, y) => x - y);
    const key = `${tri[0]}_${tri[1]}_${tri[2]}`;
    if (seen.has(key)) {
      dupes++;
    } else {
      seen.add(key);
    }
  }
  return dupes;
}

function weldVerticesAndClean(
  mesh: MeshBufferData,
  tolerance: number
): { mesh: MeshBufferData; changed: boolean } {
  const pos = mesh.positions;
  const vertCount = Math.floor(pos.length / 3);
  const scale = tolerance > 0 ? 1 / tolerance : 1e6;

  const map = new Map<string, number>();
  const remap = new Uint32Array(vertCount);
  const newPosList: number[] = [];

  for (let i = 0; i < vertCount; i++) {
    const x = pos[i * 3];
    const y = pos[i * 3 + 1];
    const z = pos[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      remap[i] = 0xffffffff;
      continue;
    }
    const key = `${Math.round(x * scale)}_${Math.round(y * scale)}_${Math.round(z * scale)}`;
    let id = map.get(key);
    if (id === undefined) {
      id = newPosList.length / 3;
      map.set(key, id);
      newPosList.push(x, y, z);
    }
    remap[i] = id;
  }

  const seenTris = new Set<string>();
  const newIndices: number[] = [];
  for (let i = 0; i + 2 < mesh.indices.length; i += 3) {
    const a = remap[mesh.indices[i]];
    const b = remap[mesh.indices[i + 1]];
    const c = remap[mesh.indices[i + 2]];
    if (a === 0xffffffff || b === 0xffffffff || c === 0xffffffff) continue;
    if (a === b || b === c || c === a) continue;

    // Zero-area check
    const ax = newPosList[a * 3], ay = newPosList[a * 3 + 1], az = newPosList[a * 3 + 2];
    const bx = newPosList[b * 3], by = newPosList[b * 3 + 1], bz = newPosList[b * 3 + 2];
    const cx = newPosList[c * 3], cy = newPosList[c * 3 + 1], cz = newPosList[c * 3 + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    if (nx * nx + ny * ny + nz * nz <= 1e-24) continue;

    const sorted = [a, b, c].sort((p, q) => p - q);
    const triKey = `${sorted[0]}_${sorted[1]}_${sorted[2]}`;
    if (seenTris.has(triKey)) continue;
    seenTris.add(triKey);

    newIndices.push(a, b, c);
  }

  // Signed volume check to flip inside-out single-shell meshes
  let signedVol6 = 0;
  for (let i = 0; i + 2 < newIndices.length; i += 3) {
    const a = newIndices[i] * 3;
    const b = newIndices[i + 1] * 3;
    const c = newIndices[i + 2] * 3;
    const ax = newPosList[a], ay = newPosList[a + 1], az = newPosList[a + 2];
    const bx = newPosList[b], by = newPosList[b + 1], bz = newPosList[b + 2];
    const cx = newPosList[c], cy = newPosList[c + 1], cz = newPosList[c + 2];
    signedVol6 +=
      ax * (by * cz - bz * cy) -
      ay * (bx * cz - bz * cx) +
      az * (bx * cy - by * cx);
  }

  let flipped = false;
  if (signedVol6 < 0) {
    for (let i = 0; i + 2 < newIndices.length; i += 3) {
      const tmp = newIndices[i + 1];
      newIndices[i + 1] = newIndices[i + 2];
      newIndices[i + 2] = tmp;
    }
    flipped = true;
  }

  const changed =
    flipped ||
    newPosList.length !== mesh.positions.length ||
    newIndices.length !== mesh.indices.length;

  const out = ensureExportableMeshData({
    positions: new Float32Array(newPosList),
    normals: new Float32Array(0),
    indices: new Uint32Array(newIndices),
    uvs: changed ? undefined : mesh.uvs,
  });

  return { mesh: out, changed };
}

function closeBoundaryLoops(mesh: MeshBufferData): { mesh: MeshBufferData; holesClosed: number } {
  const posList = Array.from(mesh.positions);
  const idxList = Array.from(mesh.indices);

  const edgeCount = new Map<string, number>();
  const directedBoundaryNext = new Map<number, number>();

  for (let i = 0; i + 2 < idxList.length; i += 3) {
    const tri = [idxList[i], idxList[i + 1], idxList[i + 2]];
    for (let k = 0; k < 3; k++) {
      const a = tri[k];
      const b = tri[(k + 1) % 3];
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      edgeCount.set(key, (edgeCount.get(key) ?? 0) + 1);
    }
  }

  for (let i = 0; i + 2 < idxList.length; i += 3) {
    const tri = [idxList[i], idxList[i + 1], idxList[i + 2]];
    for (let k = 0; k < 3; k++) {
      const a = tri[k];
      const b = tri[(k + 1) % 3];
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      if (edgeCount.get(key) === 1) {
        // Reverse direction around the hole boundary
        directedBoundaryNext.set(b, a);
      }
    }
  }

  const visited = new Set<number>();
  let holesClosed = 0;
  const starts = Array.from(directedBoundaryNext.keys()).sort((a, b) => a - b);

  for (const start of starts) {
    if (visited.has(start)) continue;
    const loop: number[] = [start];
    visited.add(start);
    let curr = directedBoundaryNext.get(start);
    let ok = true;
    while (curr !== undefined && curr !== start) {
      if (visited.has(curr) || loop.length > directedBoundaryNext.size) {
        ok = false;
        break;
      }
      visited.add(curr);
      loop.push(curr);
      curr = directedBoundaryNext.get(curr);
    }
    if (!ok || curr !== start || loop.length < 3) continue;

    let cx = 0, cy = 0, cz = 0;
    for (const v of loop) {
      cx += posList[v * 3];
      cy += posList[v * 3 + 1];
      cz += posList[v * 3 + 2];
    }
    const centerIdx = posList.length / 3;
    posList.push(cx / loop.length, cy / loop.length, cz / loop.length);

    for (let k = 0; k < loop.length; k++) {
      idxList.push(loop[k], loop[(k + 1) % loop.length], centerIdx);
    }
    holesClosed++;
  }

  if (holesClosed === 0) {
    return { mesh, holesClosed: 0 };
  }

  return {
    mesh: ensureExportableMeshData({
      positions: new Float32Array(posList),
      normals: new Float32Array(0),
      indices: new Uint32Array(idxList),
    }),
    holesClosed,
  };
}

export const repairEngine: RepairEngineAdapter = {
  async validateMesh(
    mesh: MeshBufferData,
    signal?: AbortSignal
  ): Promise<MeshValidationReport> {
    throwIfAborted(signal);

    if (isTauriModelingAvailable()) {
      const report = await invoke<MeshValidationReport>('geom_validate_mesh', {
        mesh: serializeMeshBuffer(mesh),
      });
      throwIfAborted(signal);
      return report;
    }

    const geo = meshDataToBufferGeometry(mesh);
    try {
      const topo = validateWatertightTopology(geo, 1e-6);
      const { boundsMin, boundsMax } = computeMeshBounds(mesh.positions);
      const duplicateFaces = countDuplicateFaces(mesh.indices);
      const degenerateFaces =
        (topo.collapsedFacesCount ?? 0) + (topo.invalidFacesCount ?? 0);

      const issues: string[] = [];
      if (topo.openEdgesCount > 0) {
        issues.push(`${topo.openEdgesCount} open boundary edge(s)`);
      }
      if (topo.duplicateEdgesCount > 0) {
        issues.push(`${topo.duplicateEdgesCount} non-manifold edge(s)`);
      }
      if (degenerateFaces > 0) {
        issues.push(`${degenerateFaces} degenerate/invalid face(s)`);
      }
      if (duplicateFaces > 0) {
        issues.push(`${duplicateFaces} duplicate face(s)`);
      }

      return {
        watertight: topo.isManifold && topo.openEdgesCount === 0,
        manifold: topo.duplicateEdgesCount === 0,
        nonManifoldEdges: Math.max(0, topo.duplicateEdgesCount),
        boundaryEdges: Math.max(0, topo.openEdgesCount),
        degenerateFaces,
        duplicateFaces,
        vertexCount: topo.vertexCount,
        triangleCount: topo.triangleCount,
        boundsMin,
        boundsMax,
        issues,
      };
    } finally {
      geo.dispose();
    }
  },

  async repairMesh(
    mesh: MeshBufferData,
    op: Exclude<RepairOperation, 'check'>,
    signal?: AbortSignal
  ): Promise<GeometryResult> {
    throwIfAborted(signal);
    const t0 = performance.now();

    if (isTauriModelingAvailable()) {
      const payload = await invoke<NativeMeshPayload>('geom_repair_mesh', {
        mesh: serializeMeshBuffer(mesh),
        op,
      });
      throwIfAborted(signal);
      const outMesh = ensureExportableMeshData(deserializeMeshBuffer(payload));
      const bounds = computeMeshBounds(outMesh.positions);
      return {
        mesh: outMesh,
        boundsMin: payload.boundsMin ?? payload.bounds_min ?? bounds.boundsMin,
        boundsMax: payload.boundsMax ?? payload.bounds_max ?? bounds.boundsMax,
        uvsInvalidated: payload.uvsInvalidated ?? payload.uvs_invalidated ?? false,
        uvInvalidationReason:
          payload.uvInvalidationReason ?? payload.uv_invalidation_reason,
        engine: 'tauri-rust',
        durationMs: performance.now() - t0,
      };
    }

    if (op === 'auto_level') {
      const { boundsMin } = computeMeshBounds(mesh.positions);
      const minY = boundsMin[1];
      const positions = new Float32Array(mesh.positions);
      if (Number.isFinite(minY) && minY !== 0) {
        for (let i = 1; i < positions.length; i += 3) {
          positions[i] -= minY;
        }
      }
      const outMesh = ensureExportableMeshData({
        positions,
        normals: new Float32Array(mesh.normals),
        indices: new Uint32Array(mesh.indices),
        uvs: mesh.uvs ? new Float32Array(mesh.uvs) : undefined,
      });
      const bounds = computeMeshBounds(outMesh.positions);
      return {
        mesh: outMesh,
        boundsMin: bounds.boundsMin,
        boundsMax: bounds.boundsMax,
        uvsInvalidated: false,
        engine: 'ts-fallback',
        durationMs: performance.now() - t0,
      };
    }

    const { boundsMin, boundsMax } = computeMeshBounds(mesh.positions);
    const diag = Math.hypot(
      boundsMax[0] - boundsMin[0],
      boundsMax[1] - boundsMin[1],
      boundsMax[2] - boundsMin[2]
    );
    const tol = Math.max(diag * 1e-6, 1e-6);

    const cleaned = weldVerticesAndClean(mesh, tol);
    if (op === 'weld_normals') {
      const hadUVs = Boolean(mesh.uvs && mesh.uvs.length > 0);
      const uvsInvalidated = cleaned.changed && hadUVs;
      const bounds = computeMeshBounds(cleaned.mesh.positions);
      return {
        mesh: cleaned.mesh,
        boundsMin: bounds.boundsMin,
        boundsMax: bounds.boundsMax,
        uvsInvalidated,
        uvInvalidationReason: uvsInvalidated
          ? 'Vertex welding and face cleanup re-indexed vertices, invalidating original UVs.'
          : undefined,
        engine: 'ts-fallback',
        durationMs: performance.now() - t0,
      };
    }

    // make_watertight
    const closed = closeBoundaryLoops(cleaned.mesh);
    const hadUVs = Boolean(mesh.uvs && mesh.uvs.length > 0);
    const changed = cleaned.changed || closed.holesClosed > 0;
    const uvsInvalidated = changed && hadUVs;
    const bounds = computeMeshBounds(closed.mesh.positions);

    return {
      mesh: closed.mesh,
      boundsMin: bounds.boundsMin,
      boundsMax: bounds.boundsMax,
      uvsInvalidated,
      uvInvalidationReason: uvsInvalidated
        ? 'Watertight repair closed holes and re-indexed vertices, invalidating original UVs.'
        : undefined,
      engine: 'ts-fallback',
      durationMs: performance.now() - t0,
    };
  },
};
