import * as THREE from 'three';
import Module from 'manifold-3d';
import type { IEraserEngine, EraserStrokeParams } from '../core/types';
import { bufferGeometryToManifold, manifoldToBufferGeometry } from '../utils/ManifoldUtils';
import { useDevStore } from '../../../store/useDevStore';

export class ManifoldCSGEngine implements IEraserEngine {
  readonly id = 'manifold-csg';
  readonly name = 'Exact Manifold CSG (WASM)';

  private wasm: any = null;
  private currentManifold: any = null;
  private targetMesh: THREE.Mesh | null = null;
  private isBusy = false;

  private toolSphere(radius: number, segments: number, position: [number, number, number]): any {
    const sphere = this.wasm.Manifold.sphere(radius, segments);
    try { return sphere.translate(position); } finally { sphere.delete(); }
  }

  async init(mesh: THREE.Mesh): Promise<void> {
    this.targetMesh = mesh;
    if (!this.wasm) {
      this.wasm = await Module();
      this.wasm.setup();
    }
    const preserveUVs = useDevStore.getState().preserveUVs;
    this.disposeCurrent();
    this.currentManifold = bufferGeometryToManifold(this.wasm, mesh.geometry, preserveUVs);
  }

  async applyStroke({ point, previousPoint, radius }: EraserStrokeParams): Promise<THREE.BufferGeometry> {
    if (!this.currentManifold || !this.targetMesh) {
      throw new Error('ManifoldCSGEngine not initialized');
    }

    if (this.isBusy) {
      // Return existing geometry if a previous async difference is still resolving
      return this.targetMesh.geometry;
    }

    this.isBusy = true;
    let toolManifold: any = null;
    let carved: any = null;
    try {
      const csgSegments = useDevStore.getState().csgSegments || 16;
      const preserveUVs = useDevStore.getState().preserveUVs;

      // Transform world stroke coordinates to mesh local space
      const worldScale = this.targetMesh.getWorldScale(new THREE.Vector3()).x || 1.0;
      const localRadius = radius / worldScale;

      const localPoint = this.targetMesh.worldToLocal(point.clone());
      const p2: [number, number, number] = [localPoint.x, localPoint.y, localPoint.z];

      if (previousPoint) {
        const localPrev = this.targetMesh.worldToLocal(previousPoint.clone());
        const p1: [number, number, number] = [localPrev.x, localPrev.y, localPrev.z];
        const dist = localPrev.distanceTo(localPoint);

        if (dist > localRadius * 0.2) {
          // Swept capsule / convex hull between stroke points prevents tunneling gaps
          const sphere1 = this.toolSphere(localRadius, csgSegments, p1);
          let sphere2: any = null;
          try {
            sphere2 = this.toolSphere(localRadius, csgSegments, p2);
            toolManifold = this.wasm.Manifold.hull([sphere1, sphere2]);
          } finally { sphere1.delete(); sphere2?.delete(); }
        } else {
          toolManifold = this.toolSphere(localRadius, csgSegments, p2);
        }
      } else {
        toolManifold = this.toolSphere(localRadius, csgSegments, p2);
      }

      // Exact regularized difference: Carved = Mesh \ Tool
      const prevManifold = this.currentManifold;
      carved = this.wasm.Manifold.difference(prevManifold, toolManifold);
      const result = manifoldToBufferGeometry(carved, preserveUVs);
      prevManifold.delete();
      this.currentManifold = carved;
      carved = null;
      return result;
    } finally {
      carved?.delete(); toolManifold?.delete();
      this.isBusy = false;
    }
  }

  async finalize(): Promise<THREE.BufferGeometry> {
    if (!this.currentManifold) throw new Error('Engine not initialized');
    const preserveUVs = useDevStore.getState().preserveUVs;
    return manifoldToBufferGeometry(this.currentManifold, preserveUVs);
  }

  private disposeCurrent(): void {
    if (this.currentManifold) {
      try {
        this.currentManifold.delete();
      } catch {
        // ignore deletion errors
      }
      this.currentManifold = null;
    }
  }

  dispose(): void {
    this.disposeCurrent();
    this.targetMesh = null;
  }
}
