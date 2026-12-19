/// <reference lib="webworker" />
import { IncrementalSurface } from './incremental';
import type { SurfaceDocument } from './types';
const evaluator = new IncrementalSurface();
self.onmessage = (event: MessageEvent<{ id: number; document: SurfaceDocument; resolution: number }>) => {
  try {
    const mesh = evaluator.evaluate(event.data.document, event.data.resolution);
    const data = { positions: mesh.positions.slice(), indices: mesh.indices.slice(), facePatches: mesh.facePatches.slice(), wire: mesh.wire.slice() };
    self.postMessage({ id: event.data.id, data }, { transfer: [data.positions.buffer, data.indices.buffer, data.facePatches.buffer, data.wire.buffer] });
  } catch (error) { self.postMessage({ id: event.data.id, error: String(error) }); }
};
