import * as THREE from 'three';
import { validateWatertightTopology } from './WatertightValidator';

self.onmessage = (event: MessageEvent<{ positions: Float32Array; indices?: Uint32Array }>) => {
  const geometry = new THREE.BufferGeometry();
  try {
    geometry.setAttribute('position', new THREE.BufferAttribute(event.data.positions, 3));
    if (event.data.indices) geometry.setIndex(new THREE.BufferAttribute(event.data.indices, 1));
    self.postMessage({ report: validateWatertightTopology(geometry) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    geometry.dispose();
  }
};
