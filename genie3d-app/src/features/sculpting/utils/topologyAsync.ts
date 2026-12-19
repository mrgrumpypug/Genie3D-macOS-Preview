import * as THREE from 'three';
import type { TopologyReport } from './WatertightValidator';

export const DENSE_MESH_TRIANGLES = 250_000;

/** Renderer policy only: never reduces source/export geometry. */
export function denseViewportPolicy(triangles: number) {
  return { dense: triangles > DENSE_MESH_TRIANGLES, pixelRatio: triangles > DENSE_MESH_TRIANGLES ? 1 : undefined };
}

export function topologyRequest(geometry: THREE.BufferGeometry) {
  const attribute = geometry.getAttribute('position');
  const positions = new Float32Array(attribute.count * 3);
  for (let i = 0; i < attribute.count; i++) {
    positions[i * 3] = attribute.getX(i);
    positions[i * 3 + 1] = attribute.getY(i);
    positions[i * 3 + 2] = attribute.getZ(i);
  }
  const indices = geometry.index ? new Uint32Array(geometry.index.array) : undefined;
  return { positions, indices };
}

/** Workers own copied buffers, preserving live render/undo/export arrays. */
export function validateTopologyAsync(geometry: THREE.BufferGeometry,
  done: (report: TopologyReport) => void, failed: (message: string) => void) {
  const request = topologyRequest(geometry);
  const worker = new Worker(new URL('./topology.worker.ts', import.meta.url), { type: 'module' });
  let closed = false;
  const stop = () => { closed = true; worker.terminate(); };
  worker.onmessage = (event: MessageEvent<{ report?: TopologyReport; error?: string }>) => {
    if (closed) return;
    stop();
    if (event.data.report) done(event.data.report);
    else failed(event.data.error ?? 'Topology check failed');
  };
  worker.onerror = () => { if (!closed) { stop(); failed('Topology worker unavailable'); } };
  try {
    const transfer: Transferable[] = [request.positions.buffer];
    if (request.indices) transfer.push(request.indices.buffer);
    worker.postMessage(request, transfer);
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}
