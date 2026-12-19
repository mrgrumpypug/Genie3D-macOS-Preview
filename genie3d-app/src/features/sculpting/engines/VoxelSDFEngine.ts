import * as THREE from 'three';
import type { IEraserEngine, EraserStrokeParams } from '../core/types';
import { useDevStore } from '../../../store/useDevStore';

export class VoxelSDFEngine implements IEraserEngine {
  readonly id = 'voxel-sdf';
  readonly name = 'Volumetric SDF (SurfaceNets)';

  private gridDim = 64;
  private sdfGrid: Float32Array | null = null;
  private bounds: THREE.Box3 = new THREE.Box3();
  private cellSize: THREE.Vector3 = new THREE.Vector3();
  private targetMesh: THREE.Mesh | null = null;

  async init(mesh: THREE.Mesh): Promise<void> {
    this.targetMesh = mesh;
    this.gridDim = useDevStore.getState().voxelResolution || 64;

    mesh.geometry.computeBoundingBox();
    const geomBox = mesh.geometry.boundingBox || new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
    this.bounds.copy(geomBox).expandByScalar(0.25);

    this.cellSize.set(
      (this.bounds.max.x - this.bounds.min.x) / (this.gridDim - 1),
      (this.bounds.max.y - this.bounds.min.y) / (this.gridDim - 1),
      (this.bounds.max.z - this.bounds.min.z) / (this.gridDim - 1)
    );

    const totalCells = this.gridDim * this.gridDim * this.gridDim;
    this.sdfGrid = new Float32Array(totalCells).fill(1.0);

    this.rasterizeMeshToSDF(mesh.geometry);
  }

  private getGridIndex(x: number, y: number, z: number): number {
    return x + y * this.gridDim + z * this.gridDim * this.gridDim;
  }

  async applyStroke({ point, radius }: EraserStrokeParams): Promise<THREE.BufferGeometry> {
    if (!this.sdfGrid || !this.targetMesh) throw new Error('SDF Grid uninitialized');

    // Convert world hit point to mesh local coordinates
    const worldScale = this.targetMesh.getWorldScale(new THREE.Vector3()).x || 1.0;
    const localRadius = radius / worldScale;
    const localPoint = this.targetMesh.worldToLocal(point.clone());

    // Convert local point to grid cell domain
    const relX = localPoint.x - this.bounds.min.x;
    const relY = localPoint.y - this.bounds.min.y;
    const relZ = localPoint.z - this.bounds.min.z;

    const centerCellX = Math.floor(relX / this.cellSize.x);
    const centerCellY = Math.floor(relY / this.cellSize.y);
    const centerCellZ = Math.floor(relZ / this.cellSize.z);

    const radiusCellsX = Math.ceil(localRadius / this.cellSize.x) + 1;
    const radiusCellsY = Math.ceil(localRadius / this.cellSize.y) + 1;
    const radiusCellsZ = Math.ceil(localRadius / this.cellSize.z) + 1;

    // Apply Boolean CSG Difference on localized sub-grid: phi_new = max(phi_mesh, -phi_sphere)
    for (let z = -radiusCellsZ; z <= radiusCellsZ; z++) {
      const gz = centerCellZ + z;
      if (gz < 0 || gz >= this.gridDim) continue;
      const wz = this.bounds.min.z + gz * this.cellSize.z;
      const dz = wz - localPoint.z;

      for (let y = -radiusCellsY; y <= radiusCellsY; y++) {
        const gy = centerCellY + y;
        if (gy < 0 || gy >= this.gridDim) continue;
        const wy = this.bounds.min.y + gy * this.cellSize.y;
        const dy = wy - localPoint.y;

        for (let x = -radiusCellsX; x <= radiusCellsX; x++) {
          const gx = centerCellX + x;
          if (gx < 0 || gx >= this.gridDim) continue;
          const wx = this.bounds.min.x + gx * this.cellSize.x;
          const dx = wx - localPoint.x;

          const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
          const sphereSDF = dist - localRadius;

          const idx = this.getGridIndex(gx, gy, gz);
          const currentDist = this.sdfGrid[idx];

          // Subtraction: carving material out
          this.sdfGrid[idx] = Math.max(currentDist, -sphereSDF);
        }
      }
    }

    return this.extractSurfaceNets();
  }

  private extractSurfaceNets(): THREE.BufferGeometry {
    const vertices: number[] = [];
    const indices: number[] = [];
    const dim = this.gridDim;
    if (!this.sdfGrid) return new THREE.BufferGeometry();

    const cellVertexMap = new Map<number, number>();

    const getOrCreateCellVertex = (cx: number, cy: number, cz: number): number => {
      const cellIdx = this.getGridIndex(cx, cy, cz);
      const existing = cellVertexMap.get(cellIdx);
      if (existing !== undefined) return existing;

      const vIdx = vertices.length / 3;
      cellVertexMap.set(cellIdx, vIdx);

      // Center of the dual cell in world space
      const px = this.bounds.min.x + (cx + 0.5) * this.cellSize.x;
      const py = this.bounds.min.y + (cy + 0.5) * this.cellSize.y;
      const pz = this.bounds.min.z + (cz + 0.5) * this.cellSize.z;

      vertices.push(px, py, pz);
      return vIdx;
    };

    // Connect dual quads around zero-crossing grid edges
    for (let z = 1; z < dim - 1; z++) {
      for (let y = 1; y < dim - 1; y++) {
        for (let x = 1; x < dim - 1; x++) {
          const val = this.sdfGrid[this.getGridIndex(x, y, z)];

          // Axis 0: X-axis edge crossing
          const valX = this.sdfGrid[this.getGridIndex(x + 1, y, z)];
          if ((val > 0 && valX <= 0) || (val <= 0 && valX > 0)) {
            const c0 = getOrCreateCellVertex(x, y - 1, z - 1);
            const c1 = getOrCreateCellVertex(x, y, z - 1);
            const c2 = getOrCreateCellVertex(x, y, z);
            const c3 = getOrCreateCellVertex(x, y - 1, z);

            if (val > 0) {
              indices.push(c0, c1, c2, c0, c2, c3);
            } else {
              indices.push(c0, c2, c1, c0, c3, c2);
            }
          }

          // Axis 1: Y-axis edge crossing
          const valY = this.sdfGrid[this.getGridIndex(x, y + 1, z)];
          if ((val > 0 && valY <= 0) || (val <= 0 && valY > 0)) {
            const c0 = getOrCreateCellVertex(x - 1, y, z - 1);
            const c1 = getOrCreateCellVertex(x, y, z - 1);
            const c2 = getOrCreateCellVertex(x, y, z);
            const c3 = getOrCreateCellVertex(x - 1, y, z);

            if (val > 0) {
              indices.push(c0, c2, c1, c0, c3, c2);
            } else {
              indices.push(c0, c1, c2, c0, c2, c3);
            }
          }

          // Axis 2: Z-axis edge crossing
          const valZ = this.sdfGrid[this.getGridIndex(x, y, z + 1)];
          if ((val > 0 && valZ <= 0) || (val <= 0 && valZ > 0)) {
            const c0 = getOrCreateCellVertex(x - 1, y - 1, z);
            const c1 = getOrCreateCellVertex(x, y - 1, z);
            const c2 = getOrCreateCellVertex(x, y, z);
            const c3 = getOrCreateCellVertex(x - 1, y, z);

            if (val > 0) {
              indices.push(c0, c1, c2, c0, c2, c3);
            } else {
              indices.push(c0, c2, c1, c0, c3, c2);
            }
          }
        }
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    return geometry;
  }

  private rasterizeMeshToSDF(geometry: THREE.BufferGeometry): void {
    const pos = geometry.getAttribute('position');
    if (!pos || !this.sdfGrid) return;

    // Approximate distance field from mesh vertices and triangles
    const count = pos.count;
    for (let i = 0; i < count; i++) {
      const vx = pos.getX(i);
      const vy = pos.getY(i);
      const vz = pos.getZ(i);

      const gx = Math.floor((vx - this.bounds.min.x) / this.cellSize.x);
      const gy = Math.floor((vy - this.bounds.min.y) / this.cellSize.y);
      const gz = Math.floor((vz - this.bounds.min.z) / this.cellSize.z);

      // Mark interior/surface kernel
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = gx + dx;
            const ny = gy + dy;
            const nz = gz + dz;
            if (nx >= 0 && nx < this.gridDim && ny >= 0 && ny < this.gridDim && nz >= 0 && nz < this.gridDim) {
              const idx = this.getGridIndex(nx, ny, nz);
              this.sdfGrid[idx] = Math.min(this.sdfGrid[idx], -0.2);
            }
          }
        }
      }
    }
  }

  async finalize(): Promise<THREE.BufferGeometry> {
    return this.extractSurfaceNets();
  }

  dispose(): void {
    this.sdfGrid = null;
    this.targetMesh = null;
  }
}
