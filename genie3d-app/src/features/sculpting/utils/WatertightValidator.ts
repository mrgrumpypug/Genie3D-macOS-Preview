import * as THREE from 'three';

export interface TopologyReport {
  isManifold: boolean;
  openEdgesCount: number;
  duplicateEdgesCount: number;
  triangleCount: number;
  vertexCount: number;
  collapsedFacesCount?: number;
  invalidFacesCount?: number;
}

/**
 * Checks edge incidence after positional seam unification. This is not a full
 * 2-manifold or self-intersection certification.
 * Maps spatially coincident vertices (such as split UV seams) to canonical positions
 * to ensure topologically closed surfaces with texture coordinates are accurately validated.
 */
export function validateWatertightTopology(
  geometry: THREE.BufferGeometry,
  tolerance = 1e-7
): TopologyReport {
  const posAttr = geometry.getAttribute('position');
  if (!posAttr) {
    return {
      isManifold: false,
      openEdgesCount: -1,
      duplicateEdgesCount: -1,
      triangleCount: 0,
      vertexCount: 0,
    };
  }

  const vertexCount = posAttr.count;
  let indices: ArrayLike<number>;

  if (geometry.getIndex()) {
    indices = geometry.getIndex()!.array;
  } else {
    // Generate sequential indices for non-indexed geometry
    const arr = new Uint32Array(posAttr.count);
    for (let i = 0; i < posAttr.count; i++) arr[i] = i;
    indices = arr;
  }

  const triangleCount = Math.floor(indices.length / 3);
  if (triangleCount === 0) {
    return {
      isManifold: false,
      openEdgesCount: 0,
      duplicateEdgesCount: 0,
      triangleCount: 0,
      vertexCount,
    };
  }

  // Canonical spatial hashing for vertex unification
  const scale = 1 / tolerance;
  const spatialMap = new Map<string, number>();
  const canonicalIds = new Uint32Array(vertexCount);
  let nextCanonicalId = 0;

  for (let i = 0; i < vertexCount; i++) {
    const x = Math.round(posAttr.getX(i) * scale);
    const y = Math.round(posAttr.getY(i) * scale);
    const z = Math.round(posAttr.getZ(i) * scale);
    const key = `${x}_${y}_${z}`;

    let cid = spatialMap.get(key);
    if (cid === undefined) {
      cid = nextCanonicalId++;
      spatialMap.set(key, cid);
    }
    canonicalIds[i] = cid;
  }

  const edgeMap = new Map<string, number>();
  let invalidFacesCount = indices.length % 3 !== 0 ? 1 : 0;
  let collapsedFacesCount = 0;
  let validFaces = 0;

  for (let i = 0; i < indices.length; i += 3) {
    if ([indices[i], indices[i + 1], indices[i + 2]].some(v => !Number.isInteger(v) || v < 0 || v >= vertexCount ||
      !Number.isFinite(posAttr.getX(v)) || !Number.isFinite(posAttr.getY(v)) || !Number.isFinite(posAttr.getZ(v)))) {
      invalidFacesCount++; continue;
    }
    const a = canonicalIds[indices[i]];
    const b = canonicalIds[indices[i + 1]];
    const c = canonicalIds[indices[i + 2]];

    // Skip degenerate triangles where vertices collapse
    if (a === b || b === c || c === a) { collapsedFacesCount++; continue; }
    validFaces++;

    const edges = [
      a < b ? `${a}_${b}` : `${b}_${a}`,
      b < c ? `${b}_${c}` : `${c}_${b}`,
      c < a ? `${c}_${a}` : `${a}_${c}`,
    ];

    for (const key of edges) {
      edgeMap.set(key, (edgeMap.get(key) || 0) + 1);
    }
  }

  let openEdgesCount = 0;
  let duplicateEdgesCount = 0;

  for (const count of edgeMap.values()) {
    if (count === 1) {
      openEdgesCount++; // Open boundary edge (hole)
    } else if (count > 2) {
      duplicateEdgesCount++; // Non-manifold edge (pinch / T-junction)
    }
  }

  return {
    isManifold: invalidFacesCount === 0 && collapsedFacesCount === 0 && validFaces > 0 && openEdgesCount === 0 && duplicateEdgesCount === 0,
    collapsedFacesCount,
    invalidFacesCount,
    openEdgesCount,
    duplicateEdgesCount,
    triangleCount,
    vertexCount,
  };
}
