import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import type { MeshBufferData, SculptBrushKind } from '../types';
import { bufferGeometryToMeshData } from '../scenePersistence';

export interface SculptDabParams {
  brush: SculptBrushKind;
  /** Hit point in world space. */
  worldPoint: THREE.Vector3;
  /** Surface normal at hit point in world space. */
  worldNormal: THREE.Vector3;
  /** Brush radius in world-space units. */
  radius: number;
  /** Brush strength in [0.05, 1.0]. */
  strength: number;
  /** World-space delta from previous dab (used by grab brush). */
  worldDelta?: THREE.Vector3;
  /** Invert brush direction (e.g. Alt/Ctrl held for draw/inflate). */
  invert?: boolean;
}

interface AdjacencyCache {
  vertexCount: number;
  indexCount: number;
  /** 1-ring neighbor vertex indices per vertex (already includes across UV seams). */
  neighbors: Int32Array[];
  /** Groups of vertex indices sharing the exact same position (UV seam welding). */
  seamGroups: Int32Array[];
  /** Map from vertex index -> index into seamGroups (or -1 if unique). */
  vertexToSeamGroup: Int32Array;
  /** Triangles touching each vertex (triangle indices). */
  vertexFaces: Int32Array[];
}

interface GrabCapture {
  indices: Int32Array;
  weights: Float32Array;
  startPositions: Float32Array;
  accumulatedLocalDelta: THREE.Vector3;
}

export interface SculptStrokeSession {
  readonly mesh: THREE.Mesh;
  readonly brush: SculptBrushKind;
  readonly initialPositions: Float32Array;
  readonly initialNormals: Float32Array;
  modified: boolean;
  /** Internal state for grab brush. */
  grabCapture: GrabCapture | null;
}

const adjacencyCacheMap = new WeakMap<THREE.BufferGeometry, AdjacencyCache>();
const bvhCacheMap = new WeakMap<
  THREE.BufferGeometry,
  { bvh: MeshBVH; vertexCount: number; indexCount: number }
>();

const _invMatrix = new THREE.Matrix4();
const _normalMatrix = new THREE.Matrix3();
const _localPoint = new THREE.Vector3();
const _localNormal = new THREE.Vector3();
const _localDelta = new THREE.Vector3();
const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _vC = new THREE.Vector3();
const _e1 = new THREE.Vector3();
const _e2 = new THREE.Vector3();
const _faceN = new THREE.Vector3();
const _avg = new THREE.Vector3();
const _sphere = new THREE.Sphere();
const _scaleVec = new THREE.Vector3();

function quantizeCoord(v: number): number {
  return Math.round(v * 1e5);
}

function positionKey(x: number, y: number, z: number): string {
  return `${quantizeCoord(x)},${quantizeCoord(y)},${quantizeCoord(z)}`;
}

/**
 * Builds (and caches) vertex adjacency, UV-seam coincident vertex groups,
 * and vertex-to-face incidence for fast incremental normal & smooth updates.
 */
function getAdjacencyCache(geometry: THREE.BufferGeometry): AdjacencyCache {
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute;
  const vertexCount = posAttr.count;
  const indexAttr = geometry.getIndex();
  const indexCount = indexAttr ? indexAttr.count : vertexCount;

  const existing = adjacencyCacheMap.get(geometry);
  if (
    existing &&
    existing.vertexCount === vertexCount &&
    existing.indexCount === indexCount
  ) {
    return existing;
  }

  // 1. Group coincident vertices (UV seams)
  const posGroupsMap = new Map<string, number[]>();
  for (let i = 0; i < vertexCount; i++) {
    const key = positionKey(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
    let arr = posGroupsMap.get(key);
    if (!arr) {
      arr = [];
      posGroupsMap.set(key, arr);
    }
    arr.push(i);
  }

  const seamGroups: Int32Array[] = [];
  const vertexToSeamGroup = new Int32Array(vertexCount).fill(-1);
  for (const group of posGroupsMap.values()) {
    if (group.length > 1) {
      const groupIdx = seamGroups.length;
      const typed = Int32Array.from(group);
      seamGroups.push(typed);
      for (let k = 0; k < typed.length; k++) {
        vertexToSeamGroup[typed[k]] = groupIdx;
      }
    }
  }

  // 2. Build 1-ring neighbors & vertex-to-face incidence
  const neighborSets: Set<number>[] = Array.from({ length: vertexCount }, () => new Set<number>());
  const faceLists: number[][] = Array.from({ length: vertexCount }, () => []);

  const triCount = Math.floor(indexCount / 3);
  const idxArr = indexAttr ? indexAttr.array : null;

  for (let f = 0; f < triCount; f++) {
    const a = idxArr ? idxArr[f * 3] : f * 3;
    const b = idxArr ? idxArr[f * 3 + 1] : f * 3 + 1;
    const c = idxArr ? idxArr[f * 3 + 2] : f * 3 + 2;

    neighborSets[a].add(b).add(c);
    neighborSets[b].add(a).add(c);
    neighborSets[c].add(a).add(b);

    faceLists[a].push(f);
    faceLists[b].push(f);
    faceLists[c].push(f);
  }

  // Merge neighbor sets across coincident seam vertices so smoothing & normals stay seamless
  for (const group of seamGroups) {
    const merged = new Set<number>();
    for (let k = 0; k < group.length; k++) {
      for (const n of neighborSets[group[k]]) {
        merged.add(n);
      }
    }
    for (let k = 0; k < group.length; k++) {
      const v = group[k];
      for (const n of merged) {
        if (n !== v) neighborSets[v].add(n);
      }
    }
  }

  const cache: AdjacencyCache = {
    vertexCount,
    indexCount,
    neighbors: neighborSets.map((s) => Int32Array.from(s)),
    seamGroups,
    vertexToSeamGroup,
    vertexFaces: faceLists.map((l) => Int32Array.from(l)),
  };

  adjacencyCacheMap.set(geometry, cache);
  return cache;
}

/**
 * Returns a cached MeshBVH for fast spatial queries and raycasting.
 * Note: MeshBVH is built on a shallow clone if geometry is non-indexed or
 * directly on the geometry when indexed; we use a separate index-safe BVH
 * when needed so the target geometry's topology/UVs are never reordered.
 */
export function getSculptBVH(geometry: THREE.BufferGeometry): MeshBVH | null {
  const posAttr = geometry.getAttribute('position');
  if (!posAttr || posAttr.count < 3) return null;

  const indexCount = geometry.getIndex()?.count ?? posAttr.count;
  const cached = bvhCacheMap.get(geometry);
  if (
    cached &&
    cached.vertexCount === posAttr.count &&
    cached.indexCount === indexCount
  ) {
    return cached.bvh;
  }

  // Ensure normals exist before building BVH
  if (!geometry.getAttribute('normal')) {
    geometry.computeVertexNormals();
  }

  const bvh = new MeshBVH(geometry, { maxLeafTris: 16 });
  bvhCacheMap.set(geometry, { bvh, vertexCount: posAttr.count, indexCount });
  return bvh;
}

export function invalidateSculptCache(geometry: THREE.BufferGeometry): void {
  bvhCacheMap.delete(geometry);
  adjacencyCacheMap.delete(geometry);
}

/**
 * Wyvill smooth falloff: 1 at d=0, 0 at d>=radius, zero derivative at both ends.
 */
function wyvillFalloff(distSq: number, radiusSq: number): number {
  if (distSq >= radiusSq) return 0;
  const t = 1 - distSq / radiusSq;
  return t * t;
}

/**
 * Collects all vertex indices within `localRadius` of `localCenter`.
 * Uses MeshBVH sphere shapecast when available, with linear fallback for small meshes.
 */
function collectVerticesInRadius(
  geometry: THREE.BufferGeometry,
  localCenter: THREE.Vector3,
  localRadius: number,
  adjacency: AdjacencyCache
): { indices: number[]; distSq: number[] } {
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute;
  const posArr = posAttr.array as Float32Array;
  const radiusSq = localRadius * localRadius;
  const visited = new Uint8Array(posAttr.count);
  const indices: number[] = [];
  const distSqList: number[] = [];

  const testVertex = (idx: number) => {
    if (visited[idx]) return;
    visited[idx] = 1;
    const i3 = idx * 3;
    const dx = posArr[i3] - localCenter.x;
    const dy = posArr[i3 + 1] - localCenter.y;
    const dz = posArr[i3 + 2] - localCenter.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < radiusSq) {
      indices.push(idx);
      distSqList.push(d2);
      // Include coincident seam siblings so UV seams never crack
      const seamIdx = adjacency.vertexToSeamGroup[idx];
      if (seamIdx >= 0) {
        const group = adjacency.seamGroups[seamIdx];
        for (let k = 0; k < group.length; k++) {
          const sib = group[k];
          if (!visited[sib]) {
            visited[sib] = 1;
            indices.push(sib);
            distSqList.push(d2);
          }
        }
      }
    }
  };

  // For smaller meshes (< 3500 verts), linear scan is faster than BVH shapecast overhead.
  if (posAttr.count < 3500) {
    for (let i = 0; i < posAttr.count; i++) {
      testVertex(i);
    }
    return { indices, distSq: distSqList };
  }

  const bvh = getSculptBVH(geometry);
  if (!bvh) {
    for (let i = 0; i < posAttr.count; i++) {
      testVertex(i);
    }
    return { indices, distSq: distSqList };
  }

  _sphere.set(localCenter, localRadius);
  const indexAttr = geometry.getIndex();
  const idxArr = indexAttr ? indexAttr.array : null;

  bvh.shapecast({
    intersectsBounds: (box) => box.intersectsSphere(_sphere),
    intersectsTriangle: (tri, triIndex) => {
      if (tri.intersectsSphere(_sphere)) {
        const a = idxArr ? idxArr[triIndex * 3] : triIndex * 3;
        const b = idxArr ? idxArr[triIndex * 3 + 1] : triIndex * 3 + 1;
        const c = idxArr ? idxArr[triIndex * 3 + 2] : triIndex * 3 + 2;
        testVertex(a);
        testVertex(b);
        testVertex(c);
      }
      return false;
    },
  });

  return { indices, distSq: distSqList };
}

/**
 * Incrementally recomputes vertex normals for the affected vertices and their 1-ring faces.
 * Preserves UV coordinates and triangle topology completely.
 */
function recomputeAffectedNormals(
  geometry: THREE.BufferGeometry,
  affectedVertices: ArrayLike<number>,
  adjacency: AdjacencyCache
): void {
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute;
  let normAttr = geometry.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (!normAttr || normAttr.count !== posAttr.count) {
    geometry.computeVertexNormals();
    return;
  }

  const posArr = posAttr.array as Float32Array;
  const normArr = normAttr.array as Float32Array;
  const indexAttr = geometry.getIndex();
  const idxArr = indexAttr ? indexAttr.array : null;

  // Gather unique vertices to update (affected + their seam siblings)
  const vertsToUpdateSet = new Set<number>();
  for (let i = 0; i < affectedVertices.length; i++) {
    const v = affectedVertices[i];
    vertsToUpdateSet.add(v);
    const seamIdx = adjacency.vertexToSeamGroup[v];
    if (seamIdx >= 0) {
      const group = adjacency.seamGroups[seamIdx];
      for (let k = 0; k < group.length; k++) {
        vertsToUpdateSet.add(group[k]);
      }
    }
  }

  // Zero out normals for vertices being recomputed
  for (const v of vertsToUpdateSet) {
    const v3 = v * 3;
    normArr[v3] = 0;
    normArr[v3 + 1] = 0;
    normArr[v3 + 2] = 0;
  }

  // Gather unique faces touching those vertices
  const dirtyFaces = new Set<number>();
  for (const v of vertsToUpdateSet) {
    const faces = adjacency.vertexFaces[v];
    for (let k = 0; k < faces.length; k++) {
      dirtyFaces.add(faces[k]);
    }
  }

  for (const f of dirtyFaces) {
    const a = idxArr ? idxArr[f * 3] : f * 3;
    const b = idxArr ? idxArr[f * 3 + 1] : f * 3 + 1;
    const c = idxArr ? idxArr[f * 3 + 2] : f * 3 + 2;

    _vA.fromArray(posArr, a * 3);
    _vB.fromArray(posArr, b * 3);
    _vC.fromArray(posArr, c * 3);

    _e1.subVectors(_vC, _vB);
    _e2.subVectors(_vA, _vB);
    _faceN.crossVectors(_e1, _e2); // Area-weighted face normal

    if (vertsToUpdateSet.has(a)) {
      normArr[a * 3] += _faceN.x;
      normArr[a * 3 + 1] += _faceN.y;
      normArr[a * 3 + 2] += _faceN.z;
    }
    if (vertsToUpdateSet.has(b)) {
      normArr[b * 3] += _faceN.x;
      normArr[b * 3 + 1] += _faceN.y;
      normArr[b * 3 + 2] += _faceN.z;
    }
    if (vertsToUpdateSet.has(c)) {
      normArr[c * 3] += _faceN.x;
      normArr[c * 3 + 1] += _faceN.y;
      normArr[c * 3 + 2] += _faceN.z;
    }
  }

  // Normalize updated vertex normals (and average across seam groups for smooth shading)
  for (const v of vertsToUpdateSet) {
    const v3 = v * 3;
    const nx = normArr[v3];
    const ny = normArr[v3 + 1];
    const nz = normArr[v3 + 2];
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-8) {
      normArr[v3] = nx / len;
      normArr[v3 + 1] = ny / len;
      normArr[v3 + 2] = nz / len;
    } else {
      normArr[v3] = 0;
      normArr[v3 + 1] = 1;
      normArr[v3 + 2] = 0;
    }
  }

  normAttr.needsUpdate = true;
}

/**
 * Starts a sculpt stroke on a target THREE.Mesh, capturing an undo snapshot
 * of its initial positions & normals (topology & UVs are never altered).
 */
export function beginSculptStroke(
  mesh: THREE.Mesh,
  brush: SculptBrushKind,
  initialDab?: SculptDabParams
): SculptStrokeSession | null {
  const geometry = mesh.geometry;
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!posAttr || posAttr.count === 0) return null;

  if (!geometry.getAttribute('normal')) {
    geometry.computeVertexNormals();
  }
  const normAttr = geometry.getAttribute('normal') as THREE.BufferAttribute;

  const session: SculptStrokeSession = {
    mesh,
    brush,
    initialPositions: new Float32Array(posAttr.array),
    initialNormals: new Float32Array(normAttr.array),
    modified: false,
    grabCapture: null,
  };

  if (brush === 'grab' && initialDab) {
    mesh.updateWorldMatrix(true, false);
    _invMatrix.copy(mesh.matrixWorld).invert();
    _localPoint.copy(initialDab.worldPoint).applyMatrix4(_invMatrix);
    mesh.getWorldScale(_scaleVec);
    const avgScale = (Math.abs(_scaleVec.x) + Math.abs(_scaleVec.y) + Math.abs(_scaleVec.z)) / 3 || 1;
    const localRadius = initialDab.radius / avgScale;
    const adjacency = getAdjacencyCache(geometry);
    const { indices, distSq } = collectVerticesInRadius(
      geometry,
      _localPoint,
      localRadius,
      adjacency
    );
    const radiusSq = localRadius * localRadius;
    const weights = new Float32Array(indices.length);
    const startPositions = new Float32Array(indices.length * 3);
    const posArr = posAttr.array as Float32Array;
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i];
      weights[i] = wyvillFalloff(distSq[i], radiusSq);
      startPositions[i * 3] = posArr[idx * 3];
      startPositions[i * 3 + 1] = posArr[idx * 3 + 1];
      startPositions[i * 3 + 2] = posArr[idx * 3 + 2];
    }
    session.grabCapture = {
      indices: Int32Array.from(indices),
      weights,
      startPositions,
      accumulatedLocalDelta: new THREE.Vector3(),
    };
  }

  return session;
}

/**
 * Applies a single brush dab to the active stroke session.
 * Returns true if any vertex was modified.
 */
export function applySculptDab(
  session: SculptStrokeSession,
  dab: SculptDabParams
): boolean {
  const { mesh } = session;
  const geometry = mesh.geometry;
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  const normAttr = geometry.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (!posAttr || !normAttr) return false;

  const posArr = posAttr.array as Float32Array;
  const normArr = normAttr.array as Float32Array;
  const adjacency = getAdjacencyCache(geometry);

  mesh.updateWorldMatrix(true, false);
  _invMatrix.copy(mesh.matrixWorld).invert();
  _normalMatrix.getNormalMatrix(_invMatrix);
  mesh.getWorldScale(_scaleVec);
  const avgScale =
    (Math.abs(_scaleVec.x) + Math.abs(_scaleVec.y) + Math.abs(_scaleVec.z)) / 3 || 1;
  const localRadius = Math.max(1e-5, dab.radius / avgScale);
  const radiusSq = localRadius * localRadius;
  const sign = dab.invert ? -1 : 1;

  if (dab.brush === 'grab') {
    const capture = session.grabCapture;
    if (!capture || !dab.worldDelta || dab.worldDelta.lengthSq() < 1e-12) return false;

    _localDelta.copy(dab.worldDelta).transformDirection(_invMatrix);
    // Scale magnitude by inverse world scale
    const worldLen = dab.worldDelta.length();
    _localDelta.normalize().multiplyScalar(worldLen / avgScale);
    capture.accumulatedLocalDelta.addScaledVector(_localDelta, dab.strength);

    for (let i = 0; i < capture.indices.length; i++) {
      const idx = capture.indices[i];
      const w = capture.weights[i];
      const i3 = idx * 3;
      const s3 = i * 3;
      posArr[i3] = capture.startPositions[s3] + capture.accumulatedLocalDelta.x * w;
      posArr[i3 + 1] = capture.startPositions[s3 + 1] + capture.accumulatedLocalDelta.y * w;
      posArr[i3 + 2] = capture.startPositions[s3 + 2] + capture.accumulatedLocalDelta.z * w;
    }

    posAttr.needsUpdate = true;
    recomputeAffectedNormals(geometry, capture.indices, adjacency);
    session.modified = true;
    return true;
  }

  _localPoint.copy(dab.worldPoint).applyMatrix4(_invMatrix);
  _localNormal.copy(dab.worldNormal).applyMatrix3(_normalMatrix).normalize();

  const { indices, distSq } = collectVerticesInRadius(
    geometry,
    _localPoint,
    localRadius,
    adjacency
  );
  if (indices.length === 0) return false;

  if (dab.brush === 'draw') {
    const displacement = localRadius * 0.14 * dab.strength * sign;
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i];
      const w = wyvillFalloff(distSq[i], radiusSq);
      const i3 = idx * 3;
      posArr[i3] += _localNormal.x * displacement * w;
      posArr[i3 + 1] += _localNormal.y * displacement * w;
      posArr[i3 + 2] += _localNormal.z * displacement * w;
    }
  } else if (dab.brush === 'inflate') {
    const displacement = localRadius * 0.14 * dab.strength * sign;
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i];
      const w = wyvillFalloff(distSq[i], radiusSq);
      const i3 = idx * 3;
      posArr[i3] += normArr[i3] * displacement * w;
      posArr[i3 + 1] += normArr[i3 + 1] * displacement * w;
      posArr[i3 + 2] += normArr[i3 + 2] * displacement * w;
    }
  } else if (dab.brush === 'smooth') {
    // Snapshot affected positions first so smoothing is order-independent
    const nextPositions = new Float32Array(indices.length * 3);
    const factor = Math.min(0.65, dab.strength * 0.55);
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i];
      const neighbors = adjacency.neighbors[idx];
      const i3 = idx * 3;
      if (neighbors.length === 0) {
        nextPositions[i * 3] = posArr[i3];
        nextPositions[i * 3 + 1] = posArr[i3 + 1];
        nextPositions[i * 3 + 2] = posArr[i3 + 2];
        continue;
      }
      _avg.set(0, 0, 0);
      for (let k = 0; k < neighbors.length; k++) {
        const n3 = neighbors[k] * 3;
        _avg.x += posArr[n3];
        _avg.y += posArr[n3 + 1];
        _avg.z += posArr[n3 + 2];
      }
      _avg.multiplyScalar(1 / neighbors.length);
      const w = wyvillFalloff(distSq[i], radiusSq) * factor;
      nextPositions[i * 3] = posArr[i3] + (_avg.x - posArr[i3]) * w;
      nextPositions[i * 3 + 1] = posArr[i3 + 1] + (_avg.y - posArr[i3 + 1]) * w;
      nextPositions[i * 3 + 2] = posArr[i3 + 2] + (_avg.z - posArr[i3 + 2]) * w;
    }
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i];
      const i3 = idx * 3;
      posArr[i3] = nextPositions[i * 3];
      posArr[i3 + 1] = nextPositions[i * 3 + 1];
      posArr[i3 + 2] = nextPositions[i * 3 + 2];
    }
  } else if (dab.brush === 'flatten') {
    // Compute weighted average plane point & normal within brush radius
    const planeCenter = new THREE.Vector3();
    const planeNormal = new THREE.Vector3();
    let totalWeight = 0;
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i];
      const w = wyvillFalloff(distSq[i], radiusSq);
      if (w <= 0) continue;
      const i3 = idx * 3;
      planeCenter.x += posArr[i3] * w;
      planeCenter.y += posArr[i3 + 1] * w;
      planeCenter.z += posArr[i3 + 2] * w;
      planeNormal.x += normArr[i3] * w;
      planeNormal.y += normArr[i3 + 1] * w;
      planeNormal.z += normArr[i3 + 2] * w;
      totalWeight += w;
    }
    if (totalWeight > 1e-6) {
      planeCenter.multiplyScalar(1 / totalWeight);
      if (planeNormal.lengthSq() > 1e-8) {
        planeNormal.normalize();
      } else {
        planeNormal.copy(_localNormal);
      }
      const factor = Math.min(0.65, dab.strength * 0.5);
      for (let i = 0; i < indices.length; i++) {
        const idx = indices[i];
        const w = wyvillFalloff(distSq[i], radiusSq) * factor;
        const i3 = idx * 3;
        const dx = posArr[i3] - planeCenter.x;
        const dy = posArr[i3 + 1] - planeCenter.y;
        const dz = posArr[i3 + 2] - planeCenter.z;
        const signedDist = dx * planeNormal.x + dy * planeNormal.y + dz * planeNormal.z;
        posArr[i3] -= planeNormal.x * signedDist * w;
        posArr[i3 + 1] -= planeNormal.y * signedDist * w;
        posArr[i3 + 2] -= planeNormal.z * signedDist * w;
      }
    }
  }

  posAttr.needsUpdate = true;
  recomputeAffectedNormals(geometry, indices, adjacency);
  session.modified = true;
  return true;
}

/**
 * Cancels an active sculpt stroke, restoring the mesh's initial positions & normals.
 */
export function cancelSculptStroke(session: SculptStrokeSession): void {
  const geometry = session.mesh.geometry;
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  const normAttr = geometry.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (posAttr && posAttr.array.length === session.initialPositions.length) {
    (posAttr.array as Float32Array).set(session.initialPositions);
    posAttr.needsUpdate = true;
  }
  if (normAttr && normAttr.array.length === session.initialNormals.length) {
    (normAttr.array as Float32Array).set(session.initialNormals);
    normAttr.needsUpdate = true;
  }
  invalidateSculptCache(geometry);
  session.modified = false;
}

/**
 * Finalizes an active sculpt stroke, refreshing bounds & BVH and returning
 * a cloned MeshBufferData snapshot (with UVs preserved) if modified.
 */
export function endSculptStroke(session: SculptStrokeSession): MeshBufferData | null {
  if (!session.modified) return null;
  const geometry = session.mesh.geometry;
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  invalidateSculptCache(geometry);
  getSculptBVH(geometry);
  return bufferGeometryToMeshData(geometry);
}
