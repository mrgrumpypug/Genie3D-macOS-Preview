import type { Manifold, ManifoldToplevel, Vec3 } from 'manifold-3d';
import type { FluidCommand, FluidResult, FluidSample, GeometryPacket } from './fluidTypes';

/** Worker-owned solid. Input and output coordinates are world coordinates. */
export class FluidManifoldKernel {
  private wasm: ManifoldToplevel;
  private solid: Manifold | null = null;
  private previous: FluidSample | null = null;
  private segments = 32;
  private unitSphere: Manifold | null = null;
  private preserveUVs = true;
  private interiorMaterial = 1;
  private sourceMaterials = new Map<number, number>();

  constructor(wasm: ManifoldToplevel) { this.wasm = wasm; }

  run(command: FluidCommand): FluidResult {
    const start = performance.now();
    if (command.type === 'init') {
      this.dispose();
      this.segments = command.segments;
      this.preserveUVs = command.preserveUVs && !!command.geometry.uvs;
      this.interiorMaterial = command.interiorMaterial;
      const { positions, indices, uvs, groups } = command.geometry;
      const numProp = this.preserveUVs ? 5 : 3;
      const properties = new Float32Array(positions.length / 3 * numProp);
      for (let v = 0; v < positions.length / 3; v++) {
        properties.set(positions.subarray(v * 3, v * 3 + 3), v * numProp);
        if (this.preserveUVs && uvs) properties.set(uvs.subarray(v * 2, v * 2 + 2), v * numProp + 3);
      }
      // Assign every triangle to a material, including gaps in Three.js groups.
      const materials = new Int32Array(indices.length / 3);
      for (const g of groups) materials.fill(g.materialIndex, g.start / 3, (g.start + g.count) / 3);
      const runIndex: number[] = [0];
      const runOriginalID: number[] = [];
      const firstID = this.wasm.Manifold.reserveIDs(Math.max(1, materials.length));
      for (let t = 0; t < materials.length; t++) {
        if (t === 0 || materials[t] !== materials[t - 1]) {
          if (t !== 0) runIndex.push(t * 3);
          const id = firstID + runOriginalID.length;
          runOriginalID.push(id);
          this.sourceMaterials.set(id, materials[t]);
        }
      }
      runIndex.push(indices.length);
      const mesh = new this.wasm.Mesh({ numProp, vertProperties: properties, triVerts: indices,
        runIndex: new Uint32Array(runIndex), runOriginalID: new Uint32Array(runOriginalID) });
      mesh.merge();
      try { this.solid = new this.wasm.Manifold(mesh); }
      catch (error) {
        throw new Error(`Solid check failed (${error instanceof Error ? error.message : String(error)}). Stroke restored; try Legacy or repair the input mesh.`);
      }
      this.assertValid(this.solid);
      if (this.solid.isEmpty()) throw new Error('This object is empty. Undo or select another object.');
      this.unitSphere = this.wasm.Manifold.sphere(1, this.segments);
      return { elapsedMs: performance.now() - start, triangles: this.solid.numTri() };
    }
    if (!this.solid) throw new Error('Eraser is not ready.');
    if (command.type === 'cut') {
      this.cutBatch(command.samples);
    }
    const geometry = this.output();
    return { geometry, elapsedMs: performance.now() - start, triangles: geometry.indices.length / 3 };
  }

  private assertValid(solid: Manifold) {
    const status = solid.status();
    if (status !== 'NoError') throw new Error(`Solid check failed (${status}). Stroke restored; try Legacy or repair the input mesh.`);
  }

  private sphere(sample: FluidSample): Manifold {
    const sphere = this.unitSphere!.scale(sample.radius);
    try { return sphere.translate(sample.point); } finally { sphere.delete(); }
  }

  private cutBatch(samples: FluidSample[]) {
    if (!samples.length) return;
    const tools: Manifold[] = [];
    let combined: Manifold | undefined;
    let candidate: Manifold | undefined;
    let previous = this.previous;
    try {
      for (const sample of samples) {
        if (!Number.isFinite(sample.radius) || sample.radius <= 0 || sample.point.some(v => !Number.isFinite(v))) throw new Error('Invalid brush position.');
        const endpoint = this.sphere(sample);
        if (previous && !sample.breakBefore) {
          let start: Manifold | undefined;
          try {
            start = this.sphere(previous);
            tools.push(this.wasm.Manifold.hull([start, endpoint]));
          } finally { start?.delete(); endpoint.delete(); }
        } else tools.push(endpoint);
        previous = { ...sample, point: [...sample.point] as Vec3 };
      }
      // One evaluated difference per batch; input bends and misses remain intact.
      combined = tools.length === 1 ? tools[0] : this.wasm.Manifold.union(tools);
      candidate = this.solid!.subtract(combined);
      this.assertValid(candidate);
      this.solid!.delete();
      this.solid = candidate;
      candidate = undefined;
      this.previous = previous;
    } finally {
      candidate?.delete();
      if (combined && tools.length > 1) combined.delete();
      for (const tool of tools) tool.delete();
    }
  }

  partition(tool: Manifold): { selected: GeometryPacket; remaining: GeometryPacket } {
    if (!this.solid) throw new Error('Solid is not initialized.');
    const selected = this.solid.intersect(tool);
    let remaining: Manifold | undefined;
    try {
      this.assertValid(selected);
      remaining = this.solid.subtract(tool);
      this.assertValid(remaining);
      return { selected: this.output(selected), remaining: this.output(remaining) };
    } finally { selected.delete(); remaining?.delete(); }
  }

  private output(solid = this.solid!): GeometryPacket {
    const mesh = solid.getMesh();
    const positions = new Float32Array(mesh.numVert * 3);
    const uvs = this.preserveUVs ? new Float32Array(mesh.numVert * 2) : undefined;
    for (let v = 0; v < mesh.numVert; v++) {
      positions.set(mesh.vertProperties.subarray(v * mesh.numProp, v * mesh.numProp + 3), v * 3);
      if (uvs) uvs.set(mesh.vertProperties.subarray(v * mesh.numProp + 3, v * mesh.numProp + 5), v * 2);
    }
    const groups = Array.from(mesh.runOriginalID, (id, i) => ({
      start: mesh.runIndex[i], count: mesh.runIndex[i + 1] - mesh.runIndex[i],
      materialIndex: this.sourceMaterials.get(id) ?? this.interiorMaterial,
    }));
    return { positions, indices: new Uint32Array(mesh.triVerts), uvs, groups };
  }

  dispose() {
    this.solid?.delete();
    this.unitSphere?.delete(); this.unitSphere = null;
    this.solid = null;
    this.previous = null;
    this.sourceMaterials.clear();
  }
}
