import type { FluidSample } from './fluidTypes';

/** Simplify queued raw input to a 1%-of-radius center/radius error bound.
 * Miss boundaries and endpoints are retained; no repeated simplification of the
 * already simplified path is allowed, so the tolerance cannot accumulate.
 */
export function simplifyStroke(samples: FluidSample[], fraction = 0.01): FluidSample[] {
  if (samples.length < 3) return samples;
  const retained = new Set<number>([0, samples.length - 1]);
  const ranges: [number, number][] = [];
  let start = 0;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].breakBefore) {
      retained.add(i - 1); retained.add(i); ranges.push([start, i - 1]); start = i;
    }
  }
  ranges.push([start, samples.length - 1]);
  while (ranges.length) {
    const [a, c] = ranges.pop()!;
    if (c <= a + 1) continue;
    const from = samples[a], to = samples[c];
    const d = to.point.map((v, axis) => v - from.point[axis]);
    const lengthSq = d.reduce((sum, v) => sum + v * v, 0);
    let worst = 1, split = -1;
    for (let i = a + 1; i < c; i++) {
      const middle = samples[i];
      const offset = middle.point.map((v, axis) => v - from.point[axis]);
      const t = lengthSq ? Math.max(0, Math.min(1, offset.reduce((sum, v, axis) => sum + v * d[axis], 0) / lengthSq)) : 0;
      const distance = Math.sqrt(offset.reduce((sum, v, axis) => sum + (v - t * d[axis]) ** 2, 0));
      const radiusError = Math.abs(middle.radius - (from.radius + t * (to.radius - from.radius)));
      const error = (distance + radiusError) / (fraction * Math.min(from.radius, middle.radius, to.radius));
      if (error > worst) { worst = error; split = i; }
    }
    if (split >= 0) { retained.add(split); ranges.push([a, split], [split, c]); }
  }
  return [...retained].sort((a, b) => a - b).map(i => samples[i]);
}
