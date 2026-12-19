import * as THREE from 'three';
import type { GeometryPacket } from './fluidTypes';

/** Preserve outward winding when baking or unbaking a mirrored object transform. */
export function applySolidTransform(geometry: THREE.BufferGeometry, matrix: THREE.Matrix4): THREE.BufferGeometry {
  geometry.applyMatrix4(matrix);
  if (matrix.determinant() < 0) {
    if (!geometry.index) geometry.setIndex(Array.from({ length: geometry.getAttribute('position').count }, (_, i) => i));
    const index = geometry.index!;
    for (let i = 0; i < index.count; i += 3) {
      const b = index.getX(i + 1); index.setX(i + 1, index.getX(i + 2)); index.setX(i + 2, b);
    }
    index.needsUpdate = true;
  }
  return geometry;
}

export function packGeometry(geometry: THREE.BufferGeometry): GeometryPacket {
  const pos = geometry.getAttribute('position');
  const uv = geometry.getAttribute('uv');
  const positions = new Float32Array(pos.count * 3);
  const uvs = uv ? new Float32Array(pos.count * 2) : undefined;
  for (let i = 0; i < pos.count; i++) {
    positions.set([pos.getX(i), pos.getY(i), pos.getZ(i)], i * 3);
    if (uvs && uv) uvs.set([uv.getX(i), uv.getY(i)], i * 2);
  }
  return {
    positions,
    indices: geometry.index ? new Uint32Array(geometry.index.array) : Uint32Array.from({ length: pos.count }, (_, i) => i),
    uvs,
    groups: geometry.groups.map(g => ({ ...g, materialIndex: g.materialIndex ?? 0 })),
  };
}

export function unpackGeometry(packet: GeometryPacket): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(packet.positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(packet.indices, 1));
  if (packet.uvs) geometry.setAttribute('uv', new THREE.BufferAttribute(packet.uvs, 2));
  for (const g of packet.groups) geometry.addGroup(g.start, g.count, g.materialIndex);
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

export function packetTransfers(packet: GeometryPacket): ArrayBuffer[] {
  return [packet.positions.buffer, packet.indices.buffer, ...(packet.uvs ? [packet.uvs.buffer] : [])] as ArrayBuffer[];
}
