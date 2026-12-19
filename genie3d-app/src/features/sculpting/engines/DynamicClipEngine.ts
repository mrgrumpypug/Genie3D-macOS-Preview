import * as THREE from 'three';
import type { IEraserEngine, EraserStrokeParams } from '../core/types';

export class DynamicClipEngine implements IEraserEngine {
  readonly id = 'dynamic-clip';
  readonly name = 'Dynamic Mesh Clip & Cap';

  private targetMesh: THREE.Mesh | null = null;
  private currentGeometry: THREE.BufferGeometry | null = null;

  async init(mesh: THREE.Mesh): Promise<void> {
    this.targetMesh = mesh;
    this.currentGeometry = mesh.geometry.clone();
  }

  async applyStroke({ point, radius }: EraserStrokeParams): Promise<THREE.BufferGeometry> {
    if (!this.targetMesh || !this.currentGeometry) {
      throw new Error('DynamicClipEngine not initialized');
    }

    const worldScale = this.targetMesh.getWorldScale(new THREE.Vector3()).x || 1.0;
    const localRadius = radius / worldScale;
    const localRadiusSq = localRadius * localRadius;
    const localCenter = this.targetMesh.worldToLocal(point.clone());

    const geom = this.currentGeometry;
    const posAttr = geom.getAttribute('position');
    if (!posAttr) return geom;

    let indices: Uint32Array;
    if (geom.getIndex()) {
      indices = new Uint32Array(geom.getIndex()!.array);
    } else {
      indices = new Uint32Array(posAttr.count);
      for (let i = 0; i < posAttr.count; i++) indices[i] = i;
    }

    const vertPositions: number[] = [];
    for (let i = 0; i < posAttr.count; i++) {
      vertPositions.push(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
    }

    const keptIndices: number[] = [];
    const boundaryCutSegments: [THREE.Vector3, THREE.Vector3][] = [];

    const getVertexPos = (idx: number): THREE.Vector3 => {
      const i3 = idx * 3;
      return new THREE.Vector3(vertPositions[i3], vertPositions[i3 + 1], vertPositions[i3 + 2]);
    };

    const addVertex = (v: THREE.Vector3): number => {
      const idx = vertPositions.length / 3;
      vertPositions.push(v.x, v.y, v.z);
      return idx;
    };

    // Edge-sphere intersection helper: find t in [0, 1] where ||p(t) - center|| = radius
    const intersectSphereEdge = (v1: THREE.Vector3, v2: THREE.Vector3): THREE.Vector3 => {
      const d = new THREE.Vector3().subVectors(v2, v1);
      const f = new THREE.Vector3().subVectors(v1, localCenter);

      const a = d.dot(d);
      const b = 2 * f.dot(d);
      const c = f.dot(f) - localRadiusSq;

      let discriminant = b * b - 4 * a * c;
      if (discriminant < 0) discriminant = 0;
      const sqrtDisc = Math.sqrt(discriminant);

      let t = (-b + sqrtDisc) / (2 * a);
      if (t < 0 || t > 1) {
        t = (-b - sqrtDisc) / (2 * a);
      }
      t = Math.max(0, Math.min(1, t));

      return new THREE.Vector3().lerpVectors(v1, v2, t);
    };

    const numFaces = indices.length / 3;

    for (let f = 0; f < numFaces; f++) {
      const i0 = indices[f * 3];
      const i1 = indices[f * 3 + 1];
      const i2 = indices[f * 3 + 2];

      const v0 = getVertexPos(i0);
      const v1 = getVertexPos(i1);
      const v2 = getVertexPos(i2);

      const in0 = v0.distanceToSquared(localCenter) < localRadiusSq;
      const in1 = v1.distanceToSquared(localCenter) < localRadiusSq;
      const in2 = v2.distanceToSquared(localCenter) < localRadiusSq;

      const insideCount = (in0 ? 1 : 0) + (in1 ? 1 : 0) + (in2 ? 1 : 0);

      if (insideCount === 0) {
        // Entire triangle outside sphere: keep
        keptIndices.push(i0, i1, i2);
      } else if (insideCount === 3) {
        // Entire triangle inside sphere: delete
        continue;
      } else if (insideCount === 1) {
        // 1 inside, 2 outside: Quad outside, clipped into 2 triangles
        let outA: number, outB: number;
        let vOutA: THREE.Vector3, vOutB: THREE.Vector3, vIn: THREE.Vector3;

        if (in0) {
          vIn = v0;
          outA = i1; vOutA = v1;
          outB = i2; vOutB = v2;
        } else if (in1) {
          vIn = v1;
          outA = i2; vOutA = v2;
          outB = i0; vOutB = v0;
        } else {
          vIn = v2;
          outA = i0; vOutA = v0;
          outB = i1; vOutB = v1;
        }

        const cutA = intersectSphereEdge(vIn, vOutA);
        const cutB = intersectSphereEdge(vIn, vOutB);

        const idxCutA = addVertex(cutA);
        const idxCutB = addVertex(cutB);

        // Exterior quad: (outA, outB, idxCutB) and (outA, idxCutB, idxCutA)
        keptIndices.push(outA, outB, idxCutB);
        keptIndices.push(outA, idxCutB, idxCutA);

        boundaryCutSegments.push([cutA, cutB]);
      } else if (insideCount === 2) {
        // 2 inside, 1 outside: Single smaller triangle outside
        let outV: number;
        let vOut: THREE.Vector3, vInA: THREE.Vector3, vInB: THREE.Vector3;

        if (!in0) {
          outV = i0; vOut = v0;
          vInA = v1;
          vInB = v2;
        } else if (!in1) {
          outV = i1; vOut = v1;
          vInA = v2;
          vInB = v0;
        } else {
          outV = i2; vOut = v2;
          vInA = v0;
          vInB = v1;
        }

        const cutA = intersectSphereEdge(vOut, vInA);
        const cutB = intersectSphereEdge(vOut, vInB);

        const idxCutA = addVertex(cutA);
        const idxCutB = addVertex(cutB);

        keptIndices.push(outV, idxCutA, idxCutB);
        boundaryCutSegments.push([cutB, cutA]);
      }
    }

    // Hole Capping: create inward spherical cap triangulation to seal the hole
    if (boundaryCutSegments.length >= 3) {
      const avgCenter = new THREE.Vector3();
      for (const [cA] of boundaryCutSegments) {
        avgCenter.add(cA);
      }
      avgCenter.multiplyScalar(1 / boundaryCutSegments.length);

      // Inward spherical cap center
      const capDir = new THREE.Vector3().subVectors(avgCenter, localCenter).normalize();
      const capCenter = localCenter.clone().addScaledVector(capDir, localRadius * 0.85);
      const capCenterIdx = addVertex(capCenter);

      for (const [cA, cB] of boundaryCutSegments) {
        const idA = addVertex(cA);
        const idB = addVertex(cB);
        keptIndices.push(idA, idB, capCenterIdx);
      }
    }

    const nextGeom = new THREE.BufferGeometry();
    nextGeom.setAttribute('position', new THREE.Float32BufferAttribute(vertPositions, 3));
    nextGeom.setIndex(keptIndices);
    nextGeom.computeVertexNormals();

    this.currentGeometry.dispose();
    this.currentGeometry = nextGeom;

    return nextGeom;
  }

  async finalize(): Promise<THREE.BufferGeometry> {
    if (!this.currentGeometry) throw new Error('Engine not initialized');
    return this.currentGeometry;
  }

  dispose(): void {
    if (this.currentGeometry) {
      this.currentGeometry.dispose();
      this.currentGeometry = null;
    }
    this.targetMesh = null;
  }
}
