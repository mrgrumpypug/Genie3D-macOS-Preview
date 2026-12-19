import * as THREE from 'three';

export interface ManifoldWasmModule {
  Manifold: any;
  Mesh: any;
  setup: () => void;
  [key: string]: any;
}

/**
 * Converts a Three.js BufferGeometry to a Manifold-3D instance.
 */
export function bufferGeometryToManifold(
  wasm: ManifoldWasmModule,
  geometry: THREE.BufferGeometry,
  preserveUVs = false
): any {
  // Ensure we have position data
  const posAttr = geometry.getAttribute('position');
  if (!posAttr) throw new Error('Geometry missing position attribute');

  const uvAttr = preserveUVs ? geometry.getAttribute('uv') : null;
  const hasUV = Boolean(uvAttr && uvAttr.count === posAttr.count);
  const numProp = hasUV ? 5 : 3;

  let triVerts: Uint32Array;
  let vertProperties: Float32Array;

  if (geometry.getIndex()) {
    const indices = geometry.getIndex()!.array;
    triVerts = new Uint32Array(indices);
    const vertCount = posAttr.count;
    vertProperties = new Float32Array(vertCount * numProp);

    for (let i = 0; i < vertCount; i++) {
      const pIdx = i * numProp;
      vertProperties[pIdx] = posAttr.getX(i);
      vertProperties[pIdx + 1] = posAttr.getY(i);
      vertProperties[pIdx + 2] = posAttr.getZ(i);

      if (hasUV && uvAttr) {
        vertProperties[pIdx + 3] = uvAttr.getX(i);
        vertProperties[pIdx + 4] = uvAttr.getY(i);
      }
    }
  } else {
    // Non-indexed: convert to sequential
    const count = posAttr.count;
    triVerts = new Uint32Array(count);
    vertProperties = new Float32Array(count * numProp);

    for (let i = 0; i < count; i++) {
      triVerts[i] = i;
      const pIdx = i * numProp;
      vertProperties[pIdx] = posAttr.getX(i);
      vertProperties[pIdx + 1] = posAttr.getY(i);
      vertProperties[pIdx + 2] = posAttr.getZ(i);

      if (hasUV && uvAttr) {
        vertProperties[pIdx + 3] = uvAttr.getX(i);
        vertProperties[pIdx + 4] = uvAttr.getY(i);
      }
    }
  }

  const meshGL = new wasm.Mesh({
    numProp,
    triVerts,
    vertProperties,
    tolerance: 1e-4,
  });
  meshGL.merge();

  return new wasm.Manifold(meshGL);
}

/**
 * Converts a Manifold-3D instance back to a Three.js BufferGeometry.
 */
export function manifoldToBufferGeometry(
  manifold: any,
  hasUVs = false
): THREE.BufferGeometry {
  const outMesh = manifold.getMesh();
  const geometry = new THREE.BufferGeometry();

  const numProp = outMesh.numProp || 3;
  const numVert = outMesh.numVert;
  const rawVerts = outMesh.vertProperties as Float32Array;

  const positions = new Float32Array(numVert * 3);
  let uvs: Float32Array | null = (hasUVs && numProp >= 5) ? new Float32Array(numVert * 2) : null;

  for (let i = 0; i < numVert; i++) {
    const srcIdx = i * numProp;
    const dstIdx3 = i * 3;
    positions[dstIdx3] = rawVerts[srcIdx];
    positions[dstIdx3 + 1] = rawVerts[srcIdx + 1];
    positions[dstIdx3 + 2] = rawVerts[srcIdx + 2];

    if (uvs) {
      const dstIdx2 = i * 2;
      uvs[dstIdx2] = rawVerts[srcIdx + 3];
      uvs[dstIdx2 + 1] = rawVerts[srcIdx + 4];
    }
  }

  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  if (uvs) {
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  }

  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(outMesh.triVerts), 1));
  geometry.computeVertexNormals();

  return geometry;
}
