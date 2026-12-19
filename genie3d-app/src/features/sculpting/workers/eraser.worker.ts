import Module from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { FluidManifoldKernel } from '../core/FluidManifoldKernel';
import type { FluidCommand } from '../core/fluidTypes';
import { packetTransfers } from '../core/fluidGeometry';

const ready = Module({ locateFile: () => wasmUrl }).then(wasm => {
  wasm.setup();
  return new FluidManifoldKernel(wasm);
});
// Init, cuts and finish are ordered even if WASM is still loading.
let queue = Promise.resolve();
self.onmessage = (event: MessageEvent<{ id: number; command: FluidCommand }>) => {
  const { id, command } = event.data;
  queue = queue.then(async () => {
    try {
      const kernel = await ready;
      const result = kernel.run(command);
      self.postMessage({ id, result }, { transfer: result.geometry ? packetTransfers(result.geometry) : [] });
    } catch (error) {
      self.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
    }
  });
};
