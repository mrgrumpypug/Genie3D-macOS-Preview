import * as THREE from 'three';
import type { MarchingCubes } from 'three/examples/jsm/objects/MarchingCubes.js';

// World units match the editor's two-unit model fit. Keep a few empty cells
// around the surface so the central differences always have valid neighbours.
export const RESOLUTION = 64;
export const EXTENT = 1.4;
export const FORM_SECONDS = 6;
const N = RESOLUTION;
const PLANE = N * N;
const CELLS = N / (2 * EXTENT);
const TAU = Math.PI * 2;
const { cos, sin, min, max } = Math;

export function smooth(t: number) {
  t = min(1, max(0, t));
  return t * t * (3 - 2 * t);
}

// Compact cubic density kernel. Unlike a tube sweep, adjacent turns can
// weld, divide and close holes without ever switching meshes.
function deposit(field: Float32Array, x: number, y: number, z: number, radius: number, weight: number) {
  const cx = x * CELLS + N / 2, cy = y * CELLS + N / 2, cz = z * CELLS + N / 2;
  const r = radius * CELLS, inv = 1 / (r * r);
  const x0 = max(1, Math.ceil(cx - r)), x1 = min(N - 2, cx + r);
  const y0 = max(1, Math.ceil(cy - r)), y1 = min(N - 2, cy + r);
  for (let k = max(1, Math.ceil(cz - r)); k <= min(N - 2, cz + r); k++) {
    const row = 1 - (k - cz) ** 2 * inv;
    for (let j = y0; j <= y1; j++) {
      const col = row - (j - cy) ** 2 * inv;
      if (col <= 0) continue;
      const base = k * PLANE + j * N;
      for (let i = x0; i <= x1; i++) {
        const d = col - (i - cx) ** 2 * inv;
        if (d > 0) field[base + i] += weight * d * d * d;
      }
    }
  }
}

function flow(field: Float32Array, form: number, time: number, weight: number) {
  if (weight <= 0) return;
  if (form === 3) {
    // A slowly folding core surrounded by staggered crowns of lobes.
    deposit(field, 0, 0, 0, 1.13, 4.8 * weight);
    for (let i = 0; i < 13; i++) {
      const a = i * 2.4 + time * .24;
      const z = (i - 6) / 6.7;
      const r = Math.sqrt(1 - z * z);
      const offset = .72 + .09 * cos(a * 3 - time * 1.3);
      deposit(field, offset * r * cos(a), offset * r * sin(a), offset * z,
        .57 + .07 * sin(a * 2 + time), 3.1 * weight);
    }
    return;
  }

  const samples = form === 2 ? 144 : 96;
  for (let i = 0; i < samples; i++) {
    const a = TAU * i / samples;
    if (form === 0) {
      // Trefoil, with one strand passing in front of each crossing.
      const b = a + time * .43;
      deposit(field, .68 * cos(2 * a) + .335 * cos(b), .68 * sin(2 * a) - .335 * sin(b),
        .36 * sin(2 * a + b), .404 + .016 * cos(4 * a + time), 1.15 * weight);
    } else if (form === 1) {
      // Two intertwined streams braid into a single fluted ring.
      for (const sign of [-1, 1]) {
        const b = 3 * a - time * .66;
        const r = .72 + sign * .175 * cos(b) + .048 * sin(4 * a + time);
        deposit(field, r * cos(a), r * sin(a), sign * .22 * sin(b),
          .365 + .048 * sin(b * 2 + time * .76), .62 * weight);
      }
    } else {
      const b = 11 * a - time * 1.25;
      const r = .785 + .214 * cos(b);
      deposit(field, r * cos(a), r * sin(a), .275 * sin(b) + .06 * cos(3 * a + time),
        .255 + .018 * sin(4 * a - time), 1.74 * weight);
    }
  }
}

export function phaseAt(time: number) {
  const phase = time / FORM_SECONDS;
  const form = Math.floor(phase) % 4;
  return { form, next: (form + 1) % 4, mix: smooth((phase % 1 - .45) / .55) };
}

export function updateLiquid(surface: MarchingCubes, time: number, target?: Float32Array, morph = 0) {
  const { field, normal_cache } = surface;
  field.fill(0);
  normal_cache.fill(0);
  const { form, next, mix } = phaseAt(time);
  // Pull the two sources together through a common molten core.
  const gather = 4 * mix * (1 - mix);
  flow(field, form, time, (1 - mix) * (1 - morph));
  flow(field, next, time, mix * (1 - morph));
  const bridge = Math.max(gather * (1 - morph), 4 * morph * (1 - morph));
  if (bridge > 0) deposit(field, 0, 0, 0, 1.21, 3.5 * bridge);
  if (target && morph > 0) {
    // A thick shell flows into the emerging extremities, then tightens to
    // the sampled surface. The original GLB supplies the last fine detail.
    const radius = 1.35 + 5.4 * (1 - morph);
    for (let i = 0; i < field.length; i++) {
      const density = max(0, 2 - target[i] / radius);
      field[i] += morph * density;
    }
  }
  surface.update();
  for (const attr of [surface.geometry.attributes.position, surface.geometry.attributes.normal]) {
    const buffer = attr as THREE.BufferAttribute;
    buffer.clearUpdateRanges();
    buffer.addUpdateRange(0, surface.count * 3);
  }
}
