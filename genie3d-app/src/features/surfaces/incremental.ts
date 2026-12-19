import { Vector3 } from 'three';
import { surfaceEvaluator, surfaceMesh } from './evaluate';
import type { SurfaceMeshCache } from './evaluate';
import type { SurfaceDocument } from './types';

type Mesh = ReturnType<typeof surfaceMesh>;
type State = { topology: string; document: SurfaceDocument; mesh: Mesh };

/** Worker-owned arrays stay resident; only the outgoing copies are transferred. */
export class IncrementalSurface {
  private layouts = new Map<number, State>();
  private samples: SurfaceMeshCache = new Map();
  private documentId = '';
  evaluate(document: SurfaceDocument, resolution: number): Mesh {
    if (this.documentId !== document.id) { this.layouts.clear(); this.samples.clear(); this.documentId = document.id; }
    const topology = JSON.stringify(document.patches);
    let state = this.layouts.get(resolution);
    if (!state || state.topology !== topology || state.document.points.length !== document.points.length) {
      state = { topology, document, mesh: surfaceMesh(document, resolution, this.samples) };
      this.layouts.set(resolution, state);
    } else {
      const changed = new Set<number>();
      document.points.forEach((p, id) => { if (p.some((n, k) => n !== state!.document.points[id][k])) changed.add(id); });
      const point = new Vector3();
      document.patches.forEach((patch, index) => {
        if (!patch.controls.some(row => row.some(id => changed.has(id)))) return;
        const surface = surfaceEvaluator(patch, document.points), ids = state!.mesh.patchVertices[index];
        for (let i = 0; i <= resolution; i++) for (let j = 0; j <= resolution; j++) {
          surface.getPoint(i / resolution, j / resolution, point);
          const offset = ids[i * (resolution + 1) + j] * 3;
          state!.mesh.positions[offset] = point.x; state!.mesh.positions[offset + 1] = point.y; state!.mesh.positions[offset + 2] = point.z;
        }
        let offset = index * resolution * 24;
        for (const side of [0, 1]) for (const axis of [0, 1]) for (let k = 0; k < resolution; k++) {
          const a = ids[(axis ? k : side * resolution) * (resolution + 1) + (axis ? side * resolution : k)] * 3;
          const b = ids[(axis ? k + 1 : side * resolution) * (resolution + 1) + (axis ? side * resolution : k + 1)] * 3;
          for (const start of [a, b]) for (let n = 0; n < 3; n++) state!.mesh.wire[offset++] = state!.mesh.positions[start + n];
        }
      });
      state.document = document;
    }
    // The first gesture can use the settled grid immediately. This is bounded
    // to two display densities, not a growing revision/whole-mesh history.
    if (resolution !== 2 && !this.layouts.has(2)) {
      this.layouts.set(2, { topology, document, mesh: surfaceMesh(document, 2, this.samples) });
    }
    return state.mesh;
  }
}
