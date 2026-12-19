// Synthetic CPU/kernel measurements, not pointer-to-display or GPU frame timing.
import Module from 'manifold-3d';
import * as THREE from 'three';
import { FluidManifoldKernel } from '../src/features/sculpting/core/FluidManifoldKernel.ts';
import { packGeometry } from '../src/features/sculpting/core/fluidGeometry.ts';
const wasm = await Module(); wasm.setup();
for (const [width, height] of [[192, 128], [384, 256]]) {
  const source = new THREE.SphereGeometry(1, width, height);
  const kernel = new FluidManifoldKernel(wasm);
  try {
    const init = kernel.run({ type: 'init', geometry: packGeometry(source), segments: 32, preserveUVs: true, interiorMaterial: 1 });
    const times = [];
    let last;
    for (let batch = 0; batch < 10; batch++) {
      const samples = Array.from({ length: 6 }, (_, i) => {
        const x = -0.5 + (batch * 6 + i) / 59;
        return { point: [x, 0, Math.sqrt(1 - x * x) + 0.02], radius: 0.08, breakBefore: batch === 0 && i === 0 };
      });
      last = kernel.run({ type: 'cut', samples }); times.push(last.elapsedMs);
    }
    const sorted = [...times].sort((a, b) => a - b);
    console.log(JSON.stringify({ inputTriangles: source.index.count / 3, initMs: +init.elapsedMs.toFixed(1),
      batches: times.length, samplesPerBatch: 6, medianBatchMs: +sorted[5].toFixed(1), maxBatchMs: +sorted.at(-1).toFixed(1),
      outputTriangles: last.triangles, heapUsedMiB: +(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1),
      processRssMiB: +(process.memoryUsage().rss / 1024 / 1024).toFixed(1) }));
  } finally { kernel.dispose(); source.dispose(); }
}
