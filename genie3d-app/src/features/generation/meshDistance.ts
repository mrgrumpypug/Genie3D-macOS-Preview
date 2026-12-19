import * as THREE from 'three';
import { EXTENT, RESOLUTION as N } from './liquidField.ts';

const PLANE = N * N;
const { min, max, abs, round } = Math;

// Rasterize triangles in the editor's fitted world space. Only the small
// distance grid survives this call. No GLB reload, clone or geometry edits.
export function meshDistance(root: THREE.Object3D) {
  const field = new Float32Array(N ** 3).fill(N);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const scale = N / (2 * EXTENT);
  const worldToGrid = new THREE.Matrix4().makeScale(scale, scale, scale).setPosition(N / 2, N / 2, N / 2);
  const transform = new THREE.Matrix4();
  let populated = false;
  function seed(x: number, y: number, z: number) {
    const i = round(x), j = round(y), k = round(z);
    if (min(i, j, k) < 2 || max(i, j, k) >= N - 2) return;
    field[i + j * N + k * PLANE] = 0;
    populated = true;
  }
  root.updateWorldMatrix(true, true);
  root.traverseVisible(node => {
    if (!(node instanceof THREE.Mesh)) return;
    const { index, attributes: { position } } = node.geometry as THREE.BufferGeometry;
    if (!position) return;
    transform.multiplyMatrices(worldToGrid, node.matrixWorld);
    const count = index?.count ?? position.count;
    const read = (v: THREE.Vector3, i: number) =>
      v.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(transform);
    // For dense reconstructions sample roughly one triangle per grid cell.
    // Spread the samples across the entire index buffer.
    const step = 3 * max(1, Math.ceil(count / (3 * field.length)));
    for (let i = 0; i + 2 < count; i += step) {
      read(a, i);
      read(b, i + 1).sub(a);
      read(c, i + 2).sub(a);
      seed(a.x, a.y, a.z);
      const span = max(abs(b.x), abs(b.y), abs(b.z), abs(c.x), abs(c.y), abs(c.z));
      if (span < .65) continue;
      const divisions = min(2 * N, Math.ceil(span * 1.5));
      b.divideScalar(divisions);
      c.divideScalar(divisions);
      for (let j = 0; j <= divisions; j++) {
        for (let k = 0; k <= divisions - j; k++) {
          seed(a.x + b.x * j + c.x * k, a.y + b.y * j + c.y * k, a.z + b.z * j + c.z * k);
        }
      }
    }
  });
  if (!populated) return;

  // Forward and reverse chamfer sweeps propagate distance over all 26
  // neighbours. A short diffusion pass softens voxel stair-steps in normals.
  for (const dir of [1, -1]) {
    const x = dir, y = N * dir, z = PLANE * dir;
    for (let k = 1; k < N - 1; k++) {
      for (let j = 1; j < N - 1; j++) {
        for (let i = 1; i < N - 1; i++) {
          const index = i + j * N + k * PLANE;
          const p = dir === 1 ? index : field.length - 1 - index;
          field[p] = min(field[p],
            1 + min(field[p - x], field[p - y], field[p - z]),
            Math.SQRT2 + min(field[p - y - x], field[p - y + x],
              field[p - z - y], field[p - z + y], field[p - z - x], field[p - z + x]),
            1.732 + min(field[p - z - y - x], field[p - z - y + x],
              field[p - z + y - x], field[p - z + y + x]));
        }
      }
    }
  }
  const temp = new Float32Array(field.length);
  for (let pass = 0; pass < 4; pass++) {
    temp.set(field);
    for (let k = 2; k < N - 2; k++) {
      for (let j = 2; j < N - 2; j++) {
        for (let i = 2; i < N - 2; i++) {
          const p = i + j * N + k * PLANE;
          field[p] = (temp[p] * 2 + temp[p - 1] + temp[p + 1] + temp[p - N] +
            temp[p + N] + temp[p - PLANE] + temp[p + PLANE]) / 8;
        }
      }
    }
  }
  return field;
}
