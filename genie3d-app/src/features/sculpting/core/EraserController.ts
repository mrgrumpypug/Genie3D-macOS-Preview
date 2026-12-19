import * as THREE from 'three';
import type { IEraserEngine, EraserStrokeParams } from './types';
import { ManifoldCSGEngine } from '../engines/ManifoldCSGEngine';
import { VoxelSDFEngine } from '../engines/VoxelSDFEngine';
import { DynamicClipEngine } from '../engines/DynamicClipEngine';
import { useDevStore, type EraserMethod } from '../../../store/useDevStore';
import { validateWatertightTopology } from '../utils/WatertightValidator';

/** Legacy choices with serialized lifetime and explicit geometry ownership. */
export class EraserController {
  private activeEngine: IEraserEngine | null = null;
  private targetMesh: THREE.Mesh;
  private isStroking = false;
  private disposed = false;
  private lastHitPoint: THREE.Vector3 | null = null;
  private before: THREE.BufferGeometry | null = null;
  private tail: Promise<void> = Promise.resolve();
  private failed = false;
  private radius = 0.15;
  private method: EraserMethod | null = null;

  constructor(targetMesh: THREE.Mesh) { this.targetMesh = targetMesh; }

  private createEngine(method: EraserMethod): IEraserEngine {
    switch (method) {
      case 'voxel-sdf': return new VoxelSDFEngine();
      case 'dynamic-clip': return new DynamicClipEngine();
      default: return new ManifoldCSGEngine();
    }
  }

  async switchEngine(_method: EraserMethod): Promise<void> {
    // Read the current mesh and choice at the next stroke. Never dispose in-flight work.
    await this.tail;
    if (!this.isStroking) { this.activeEngine?.dispose(); this.activeEngine = null; }
  }

  onPointerDown(point: THREE.Vector3, normal?: THREE.Vector3): Promise<void> {
    if (this.disposed || this.isStroking) return this.tail;
    this.isStroking = true; this.failed = false;
    this.radius = useDevStore.getState().brushRadius;
    this.before?.dispose(); this.before = this.targetMesh.geometry.clone();
    this.lastHitPoint = point.clone();
    const method = useDevStore.getState().activeMethod;
    this.tail = this.tail.then(async () => {
      if (this.disposed) return;
      if (!this.activeEngine || method !== this.method) {
        this.activeEngine?.dispose();
        this.activeEngine = this.createEngine(method); this.method = method;
      }
      await this.activeEngine.init(this.targetMesh);
    }).catch(error => this.failure(error));
    return this.enqueue({ point: point.clone(), radius: this.radius, normal: normal?.clone() });
  }

  onPointerMove(point: THREE.Vector3, normal?: THREE.Vector3): Promise<void> {
    if (!this.isStroking || !this.lastHitPoint || this.disposed) return this.tail;
    if (this.lastHitPoint.distanceTo(point) < this.radius * 0.25) return this.tail;
    const previousPoint = this.lastHitPoint.clone(); this.lastHitPoint.copy(point);
    return this.enqueue({ point: point.clone(), previousPoint, radius: this.radius, normal: normal?.clone() });
  }

  private enqueue(params: EraserStrokeParams) {
    this.tail = this.tail.then(async () => {
      if (this.disposed || this.failed || !this.activeEngine) return;
      const t0 = performance.now();
      const result = await this.activeEngine.applyStroke(params);
      if (this.disposed) return;
      // Engines may retain their output. The renderer owns a distinct copy.
      const owned = this.copyForRenderer(result);
      this.targetMesh.geometry.dispose(); this.targetMesh.geometry = owned;
      useDevStore.getState().setMetrics({ lastOpTimeMs: performance.now() - t0, validation: 'checking' });
    }).catch(error => this.failure(error));
    return this.tail;
  }

  private failure(error: unknown) {
    this.failed = true;
    console.error('Legacy eraser stroke failed:', error);
  }

  private copyForRenderer(geometry: THREE.BufferGeometry) {
    const owned = geometry.clone();
    // Legacy engines do not return material runs. A mesh previously edited in
    // Fluid beta has an array material and needs a default run to stay visible.
    if (Array.isArray(this.targetMesh.material) && !owned.groups.length) {
      owned.addGroup(0, owned.index?.count ?? owned.getAttribute('position').count, 0);
    }
    return owned;
  }

  async onPointerUp(): Promise<THREE.BufferGeometry | null> {
    if (!this.isStroking || this.disposed) return null;
    this.isStroking = false; this.lastHitPoint = null;
    await this.tail;
    if (this.disposed) return null;
    try {
      if (this.failed || !this.activeEngine) throw new Error('Eraser stroke failed');
      const finalized = await this.activeEngine.finalize();
      if (this.disposed) return null;
      const result = this.copyForRenderer(finalized);
      this.targetMesh.geometry.dispose(); this.targetMesh.geometry = result;
      const report = validateWatertightTopology(result);
      useDevStore.getState().setMetrics({ ...report, hasHoles: report.openEdgesCount > 0, validation: report.triangleCount ? 'checked' : 'empty' });
      this.before?.dispose(); this.before = null;
      return result;
    } catch (error) {
      this.failure(error);
      if (this.before) { this.targetMesh.geometry.dispose(); this.targetMesh.geometry = this.before; this.before = null; }
      const report = validateWatertightTopology(this.targetMesh.geometry);
      useDevStore.getState().setMetrics({ ...report, hasHoles: report.openEdgesCount > 0 });
      return null;
    }
  }

  dispose() {
    this.disposed = true;
    if (this.before) {
      this.targetMesh.geometry.dispose(); this.targetMesh.geometry = this.before; this.before = null;
    }
    void this.tail.finally(() => { this.activeEngine?.dispose(); this.activeEngine = null; this.before?.dispose(); this.before = null; });
  }
}
