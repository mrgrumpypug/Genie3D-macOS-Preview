import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';

/** Closest projected triangle within a bounded pixel disk. Unlike a ray fan,
 * this cannot skip a fragment simply because it falls between sample rays.
 * Geometry/BVH must be in world coordinates. Behind-camera nodes are conservative.
 */
export function closestFootprintPoint(bvh: MeshBVH, camera: THREE.Camera,
  width: number, height: number, x: number, y: number, radius: number): THREE.Vector2 | null {
  const cursor = new THREE.Vector3(x, y, 0);
  const projected = new THREE.Triangle();
  const point = new THREE.Vector3();
  const corner = new THREE.Vector3();
  const view = new THREE.Vector3();
  let best = radius * radius;
  let result: THREE.Vector2 | null = null;
  const project = (world: THREE.Vector3, out: THREE.Vector3) => {
    out.copy(world).project(camera);
    out.set((out.x + 1) * width / 2, (1 - out.y) * height / 2, 0);
    return out;
  };
  bvh.shapecast({
    intersectsBounds(box) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < 8; i++) {
        corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
        if (view.copy(corner).applyMatrix4(camera.matrixWorldInverse).z >= -0.00001) return true;
        project(corner, point);
        minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x);
        minY = Math.min(minY, point.y); maxY = Math.max(maxY, point.y);
      }
      const dx = Math.max(minX - x, 0, x - maxX), dy = Math.max(minY - y, 0, y - maxY);
      return dx * dx + dy * dy <= best;
    },
    intersectsTriangle(triangle) {
      if ([triangle.a, triangle.b, triangle.c].some(v => view.copy(v).applyMatrix4(camera.matrixWorldInverse).z >= -0.00001)) return false;
      project(triangle.a, projected.a); project(triangle.b, projected.b); project(triangle.c, projected.c);
      projected.closestPointToPoint(cursor, point);
      const distance = point.distanceToSquared(cursor);
      if (distance < best) {
        best = distance;
        // Nudge inside the triangle so an exact silhouette edge survives ray precision.
        const center = projected.getMidpoint(new THREE.Vector3());
        point.lerp(center, 0.0001);
        result = new THREE.Vector2(point.x, point.y);
      }
      return false;
    },
  });
  return result;
}
