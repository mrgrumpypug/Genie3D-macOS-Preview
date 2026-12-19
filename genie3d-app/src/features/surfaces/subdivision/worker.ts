import { evaluateSubdivision } from './evaluate';
import type { SubdivisionBasis, SubdivisionDocument, SubdivisionLayout } from './types';

let basis: SubdivisionBasis | undefined, layout: SubdivisionLayout | undefined;
self.onmessage = (event: MessageEvent<{ id: number; document: SubdivisionDocument; basis?: SubdivisionBasis; layout?: SubdivisionLayout }>) => {
  const request = event.data;
  try {
    if (request.basis) basis = request.basis;
    if (request.layout) layout = request.layout;
    if (!basis || !layout) throw new Error('Subdivision worker not initialized');
    const started = performance.now();
    const result = evaluateSubdivision(request.document, basis, layout);
    self.postMessage({ id: request.id, revision: request.document.revision, result, elapsed: performance.now() - started },
      { transfer: [result.positions.buffer, result.normals.buffer, result.precisePositions.buffer, result.wire.buffer, result.cage.buffer] });
  } catch (error) {
    self.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) });
  }
};
