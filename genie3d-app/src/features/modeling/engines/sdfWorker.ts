/**
 * Dedicated WebWorker for off-main-thread SDF evaluation & surface extraction.
 * Supports stale-job cancellation and zero-copy Transferable ArrayBuffer replies.
 */
import type { SdfBlendOp, SdfOperand } from '../types';
import { evaluateSdfSync } from './sdfEngine';

type WorkerRequest =
  | {
      type: 'evaluate';
      jobId: number;
      operands: SdfOperand[];
      op: SdfBlendOp;
      smoothness: number;
      resolution: number;
    }
  | {
      type: 'cancel';
      jobId: number;
    };

const cancelledJobs = new Set<number>();

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (msg.type === 'cancel') {
    cancelledJobs.add(msg.jobId);
    return;
  }

  if (msg.type === 'evaluate') {
    const { jobId, operands, op, smoothness, resolution } = msg;
    if (cancelledJobs.has(jobId)) {
      cancelledJobs.delete(jobId);
      self.postMessage({
        type: 'error',
        jobId,
        message: 'SDF job cancelled before start',
        aborted: true,
      });
      return;
    }

    try {
      const result = evaluateSdfSync(
        operands,
        op,
        smoothness,
        resolution,
        () => cancelledJobs.has(jobId)
      );
      cancelledJobs.delete(jobId);

      const { positions, normals, indices } = result.mesh;
      self.postMessage(
        {
          type: 'result',
          jobId,
          positions,
          normals,
          indices,
          boundsMin: result.boundsMin,
          boundsMax: result.boundsMax,
        },
        [positions.buffer, normals.buffer, indices.buffer] as unknown as Transferable[]
      );
    } catch (err) {
      cancelledJobs.delete(jobId);
      const aborted = err instanceof DOMException && err.name === 'AbortError';
      self.postMessage({
        type: 'error',
        jobId,
        message: err instanceof Error ? err.message : String(err),
        aborted,
      });
    }
  }
};
