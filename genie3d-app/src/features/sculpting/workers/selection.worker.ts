import Module from 'manifold-3d';
import type { Manifold } from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { FluidManifoldKernel } from '../core/FluidManifoldKernel';
import { selectionVolume } from '../core/selectionVolume';
import type { SelectionInput, SelectionResult } from '../core/selectionVolume';
import { packetTransfers } from '../core/fluidGeometry';

const ready = Module({ locateFile: () => wasmUrl }).then(wasm => { wasm.setup(); return wasm; });
let volume: Manifold | null = null;
let queue = Promise.resolve();
self.onmessage = (event: MessageEvent<SelectionInput>) => {
  queue = queue.then(async () => {
    const wasm = await ready;
    let candidate: Manifold | undefined;
    let tool: Manifold | undefined;
    try {
      const { stroke, meshes } = event.data;
      tool = selectionVolume(wasm, stroke);
      if (!volume || stroke.mode === 'replace') {
        if (stroke.mode === 'subtract') candidate = tool.subtract(tool);
        else { candidate = tool; tool = undefined; }
      } else candidate = stroke.mode === 'add' ? volume.add(tool) : volume.subtract(tool);
      if (candidate.status() !== 'NoError') throw new Error('Selection shape could not be resolved.');
      const result: SelectionResult[] = [];
      for (const mesh of meshes) {
        const kernel = new FluidManifoldKernel(wasm);
        try {
          kernel.run({ type: 'init', geometry: mesh.geometry, segments: 16, preserveUVs: true, interiorMaterial: mesh.interior });
          result.push({ id: mesh.id, ...kernel.partition(candidate) });
        } finally { kernel.dispose(); }
      }
      volume?.delete(); volume = candidate; candidate = undefined;
      self.postMessage({ result }, { transfer: result.flatMap(r => [...packetTransfers(r.selected), ...packetTransfers(r.remaining)]) });
    } catch (error) { self.postMessage({ error: error instanceof Error ? error.message : String(error) }); }
    finally { tool?.delete(); candidate?.delete(); }
  });
};
