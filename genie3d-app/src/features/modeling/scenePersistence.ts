import * as THREE from 'three';
import type {
  MeshBufferData,
  ModelingSessionState,
  NodeTransform,
  PrimitiveKind,
  PrimitiveParams,
  SceneNode,
} from './types';

export function cloneMeshBufferData(mesh: MeshBufferData): MeshBufferData {
  return {
    positions: new Float32Array(mesh.positions),
    normals: new Float32Array(mesh.normals),
    indices: new Uint32Array(mesh.indices),
    uvs: mesh.uvs ? new Float32Array(mesh.uvs) : undefined,
  };
}

export function bufferGeometryToMeshData(geometry: THREE.BufferGeometry): MeshBufferData {
  const posAttr = geometry.getAttribute('position');
  if (!posAttr) {
    throw new Error('BufferGeometry is missing a position attribute.');
  }

  let normAttr = geometry.getAttribute('normal');
  if (!normAttr) {
    geometry.computeVertexNormals();
    normAttr = geometry.getAttribute('normal');
  }

  const uvAttr = geometry.getAttribute('uv');
  const indexAttr = geometry.getIndex();

  const positions = new Float32Array(posAttr.array.length);
  for (let i = 0; i < posAttr.array.length; i++) {
    positions[i] = posAttr.array[i] ?? 0;
  }

  const normals = new Float32Array(positions.length);
  if (normAttr) {
    for (let i = 0; i < Math.min(normals.length, normAttr.array.length); i++) {
      normals[i] = normAttr.array[i] ?? 0;
    }
  }

  let indices: Uint32Array;
  if (indexAttr) {
    indices = new Uint32Array(indexAttr.array.length);
    for (let i = 0; i < indexAttr.array.length; i++) {
      indices[i] = indexAttr.array[i] ?? 0;
    }
  } else {
    const vertCount = Math.floor(positions.length / 3);
    indices = new Uint32Array(vertCount);
    for (let i = 0; i < vertCount; i++) {
      indices[i] = i;
    }
  }

  let uvs: Float32Array | undefined;
  if (uvAttr) {
    uvs = new Float32Array(uvAttr.array.length);
    for (let i = 0; i < uvAttr.array.length; i++) {
      uvs[i] = uvAttr.array[i] ?? 0;
    }
  }

  return { positions, normals, indices, uvs };
}

export function meshDataToBufferGeometry(data: MeshBufferData): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(data.positions), 3));
  if (data.normals.length === data.positions.length) {
    geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(data.normals), 3));
  }
  if (data.uvs && data.uvs.length > 0) {
    geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(data.uvs), 2));
  }
  if (data.indices.length > 0) {
    geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(data.indices), 1));
  }
  if (data.normals.length !== data.positions.length) {
    geometry.computeVertexNormals();
  }
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

export function buildPrimitiveGeometry(kind: PrimitiveKind, params: PrimitiveParams): THREE.BufferGeometry {
  switch (kind) {
    case 'sphere': {
      const p = params as { radius: number };
      return new THREE.SphereGeometry(p.radius ?? 0.45, 32, 24);
    }
    case 'box': {
      const p = params as { width: number; height: number; depth: number };
      return new THREE.BoxGeometry(p.width ?? 0.75, p.height ?? 0.75, p.depth ?? 0.75, 2, 2, 2);
    }
    case 'cylinder': {
      const p = params as { radiusTop: number; radiusBottom: number; height: number };
      return new THREE.CylinderGeometry(p.radiusTop ?? 0.35, p.radiusBottom ?? 0.35, p.height ?? 0.85, 32, 2);
    }
    case 'capsule': {
      const p = params as { radius: number; length: number };
      return new THREE.CapsuleGeometry(p.radius ?? 0.28, p.length ?? 0.55, 12, 24);
    }
    case 'cone': {
      const p = params as { radius: number; height: number };
      return new THREE.ConeGeometry(p.radius ?? 0.4, p.height ?? 0.85, 32, 2);
    }
    case 'torus': {
      const p = params as { majorRadius: number; minorRadius: number };
      return new THREE.TorusGeometry(p.majorRadius ?? 0.42, p.minorRadius ?? 0.14, 20, 36);
    }
  }
}

export function primitiveToMeshBuffer(
  kind: PrimitiveKind,
  params: PrimitiveParams,
  transform?: NodeTransform
): MeshBufferData {
  const geo = buildPrimitiveGeometry(kind, params);
  if (transform) {
    const matrix = new THREE.Matrix4().compose(
      new THREE.Vector3(...transform.position),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(...transform.rotation)),
      new THREE.Vector3(...transform.scale)
    );
    geo.applyMatrix4(matrix);
  }
  const data = bufferGeometryToMeshData(geo);
  geo.dispose();
  return data;
}

export function cloneSceneNode(node: SceneNode): SceneNode {
  const base = {
    ...node,
    transform: {
      position: [...node.transform.position] as [number, number, number],
      rotation: [...node.transform.rotation] as [number, number, number],
      scale: [...node.transform.scale] as [number, number, number],
    },
    material: { ...node.material },
  };
  switch (node.kind) {
    case 'imported_mesh':
      return { ...base, kind: 'imported_mesh', sourceUrl: node.sourceUrl, sourceMeshId: node.sourceMeshId, hasTexture: node.hasTexture, uvsInvalidated: node.uvsInvalidated };
    case 'primitive':
      return {
        ...base,
        kind: 'primitive',
        primitive: node.primitive,
        params: { ...node.params },
        sculptedMesh: node.sculptedMesh ? cloneMeshBufferData(node.sculptedMesh) : undefined,
      };
    case 'sdf_blend':
      return {
        ...base,
        kind: 'sdf_blend',
        op: node.op,
        smoothness: node.smoothness,
        operands: structuredClone(node.operands),
        mesh: cloneMeshBufferData(node.mesh),
        uvsInvalidated: true,
        uvInvalidationReason: node.uvInvalidationReason,
      };
    case 'boolean_result':
      return {
        ...base,
        kind: 'boolean_result',
        op: node.op,
        sourceNames: [...node.sourceNames],
        mesh: cloneMeshBufferData(node.mesh),
        uvsInvalidated: node.uvsInvalidated,
        uvInvalidationReason: node.uvInvalidationReason,
      };
  }
}

export function computeMeshBounds(positions: Float32Array): {
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
} {
  if (positions.length < 3) {
    return { boundsMin: [0, 0, 0], boundsMax: [0, 0, 0] };
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return {
    boundsMin: [minX, minY, minZ],
    boundsMax: [maxX, maxY, maxZ],
  };
}

const STORAGE_PREFIX = 'genie3d:modeling_session:';

export function saveSessionSnapshot(session: ModelingSessionState): void {
  try {
    if (typeof localStorage === 'undefined') return;
    // Persist lightweight metadata only (primitives, transforms, tool state); large binary meshes stay in memory/project store.
    const compactNodes = session.nodes
      .filter((n) => n.kind === 'primitive' || n.kind === 'imported_mesh')
      .map((n) => (n.kind === 'primitive' ? { ...n, sculptedMesh: undefined } : n));
    localStorage.setItem(
      `${STORAGE_PREFIX}${session.sessionId}`,
      JSON.stringify({
        sessionId: session.sessionId,
        nodes: compactNodes,
        selectedNodeIds: session.selectedNodeIds,
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function clearSessionSnapshot(sessionId: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(`${STORAGE_PREFIX}${sessionId}`);
  } catch {
    // Ignore
  }
}
