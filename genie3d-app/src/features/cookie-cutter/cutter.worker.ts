import Module from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { buildCutter } from './geometry';
import type { Point, CutterSettings, CutterDetails } from './model';
const ready = Module({ locateFile: () => wasmUrl }).then(wasm => { wasm.setup(); return wasm; });
self.onmessage = async (event: MessageEvent<{ points: Point[]; settings: CutterSettings; details?: CutterDetails; curvature?: number; cornerPoints?: number[] }>) => {
  try {
    const wasm = await ready, mesh = buildCutter(wasm, event.data.points, event.data.settings, event.data.details, event.data.curvature, event.data.cornerPoints);
    self.postMessage({ mesh }, { transfer: [mesh.positions.buffer, mesh.indices.buffer] });
  } catch (error) { self.postMessage({ error: error instanceof Error ? error.message : String(error) }); }
};
