import { Vector3, Vector4, MathUtils } from 'three';
import { NURBSSurface } from 'three/examples/jsm/curves/NURBSSurface.js';
import type { SurfaceDocument, SurfaceOperation, SurfacePatch, Vec3 } from './types';

export function surfaceEvaluator(patch: SurfacePatch, points: Vec3[]) {
  const poles = patch.controls.map((row, i) => row.map((id, j) => new Vector4(...points[id], patch.weights[i][j])));
  return new NURBSSurface(patch.knots_u.length - poles.length - 1, patch.knots_v.length - poles[0].length - 1,
    patch.knots_u, patch.knots_v, poles);
}

/** Same shared-boundary keys as the authoritative evaluator; no coordinate welding. */
export type SurfaceMeshCache = Map<string, { topology: string; controls: Float64Array; samples: Float64Array }>;
export function surfaceMesh(document: SurfaceDocument, resolution = 6, cache?: SurfaceMeshCache) {
  if (document.version !== 1 || document.patches.length > 4096 || document.points.length > 100000 || resolution < 2 || resolution > 24) throw new Error('Surface display budget exceeded');
  const vertices: number[] = [], indices: number[] = [], facePatches: number[] = [], wire: number[] = [];
  const patchVertices: Uint32Array[] = [];
  const keys = new Map<string, number>();
  const point = new Vector3();
  document.patches.forEach((patch, patchIndex) => {
    const ids: number[] = [];
    const grid = patch.controls, nu = grid.length, nv = grid[0].length;
    const coordinates = new Float64Array(grid.flatMap(row => row.flatMap(id => document.points[id])));
    const topology = JSON.stringify(patch), key = `${patch.id}:${resolution}`;
    const matches = (entry?: { topology: string; controls: Float64Array }) => entry?.topology === topology && entry.controls.length === coordinates.length && entry.controls.every((n, i) => n === coordinates[i]);
    let entry = cache?.get(key);
    if (!matches(entry)) {
      const samples = new Float64Array((resolution + 1) ** 2 * 3), full = resolution === 2 ? cache?.get(`${patch.id}:6`) : undefined;
      if (full && matches(full)) {
        for (let i = 0; i <= 2; i++) for (let j = 0; j <= 2; j++) samples.set(full.samples.subarray((i * 3 * 7 + j * 3) * 3, (i * 3 * 7 + j * 3) * 3 + 3), (i * 3 + j) * 3);
      } else {
        const surface = surfaceEvaluator(patch, document.points);
        for (let i = 0; i <= resolution; i++) for (let j = 0; j <= resolution; j++) {
          surface.getPoint(i / resolution, j / resolution, point); samples.set(point.toArray(), (i * (resolution + 1) + j) * 3);
        }
      }
      entry = { topology, controls: coordinates, samples }; cache?.set(key, entry);
    }
    const samples = entry!.samples;
    for (let i = 0; i <= resolution; i++) for (let j = 0; j <= resolution; j++) {
      const offset = (i * (resolution + 1) + j) * 3;
      let key: string;
      if ((i === 0 || i === resolution) && (j === 0 || j === resolution)) key = `c:${grid[i === 0 ? 0 : nu - 1][j === 0 ? 0 : nv - 1]}`;
      else if (i === 0 || i === resolution || j === 0 || j === resolution) {
        let edge = i === 0 || i === resolution ? grid[i === 0 ? 0 : nu - 1] : grid.map(row => row[j === 0 ? 0 : nv - 1]);
        let t = i === 0 || i === resolution ? j : i;
        const forward = edge.join(','), backward = [...edge].reverse().join(',');
        if (forward > backward) { edge = [...edge].reverse(); t = resolution - t; }
        key = edge.every(n => n === edge[0]) ? `c:${edge[0]}` : `e:${edge.join(',')}:${t}`;
      } else key = `p:${patchIndex}:${i}:${j}`;
      let index = keys.get(key);
      if (index === undefined) { index = vertices.length / 3; keys.set(key, index); vertices.push(samples[offset], samples[offset + 1], samples[offset + 2]); }
      ids.push(index);
    }
    patchVertices.push(new Uint32Array(ids));
    for (let i = 0; i < resolution; i++) for (let j = 0; j < resolution; j++) {
      const a = ids[i * (resolution + 1) + j], b = ids[(i + 1) * (resolution + 1) + j];
      const c = ids[(i + 1) * (resolution + 1) + j + 1], d = ids[i * (resolution + 1) + j + 1];
      const triangles = (i === resolution - 1 && j === 0) || (i === 0 && j === resolution - 1) ? [[a, b, d], [b, c, d]] : [[a, b, c], [a, c, d]];
      for (const face of triangles) if (new Set(face).size === 3) { indices.push(...(patch.orientation === -1 ? face.reverse() : face)); facePatches.push(patchIndex); }
    }
    for (const side of [0, 1]) for (const axis of [0, 1]) for (let k = 0; k < resolution; k++) {
      const a = ((axis ? k : side * resolution) * (resolution + 1) + (axis ? side * resolution : k)) * 3;
      const b = ((axis ? k + 1 : side * resolution) * (resolution + 1) + (axis ? side * resolution : k + 1)) * 3;
      wire.push(samples[a], samples[a + 1], samples[a + 2], samples[b], samples[b + 1], samples[b + 2]);
    }
  });
  return { positions: new Float32Array(vertices), indices: new Uint32Array(indices), facePatches: new Uint32Array(facePatches), wire: new Float32Array(wire), patchVertices };
}

export function previewTransform(document: SurfaceDocument, operation: SurfaceOperation): SurfaceDocument {
  const ids = operation.ids || [], value = operation.value;
  if (!ids.length || !value || value.some(n => !Number.isFinite(n))) return document;
  const center = ids.reduce((sum, id) => sum.add(new Vector3(...document.points[id])), new Vector3()).divideScalar(ids.length);
  const points = document.points.map(p => [...p] as Vec3);
  for (const id of ids) {
    if (document.pins.includes(id)) continue;
    const p = new Vector3(...points[id]);
    if (operation.kind === 'move') p.add(new Vector3(...value));
    else if (operation.kind === 'scale') p.sub(center).multiply(new Vector3(...value)).add(center);
    else if (operation.kind === 'rotate') {
      p.sub(center).applyAxisAngle(new Vector3(1, 0, 0), MathUtils.degToRad(value[0]))
        .applyAxisAngle(new Vector3(0, 1, 0), MathUtils.degToRad(value[1]))
        .applyAxisAngle(new Vector3(0, 0, 1), MathUtils.degToRad(value[2])).add(center);
    }
    points[id] = p.toArray() as Vec3;
  }
  return { ...document, points };
}

/** Bounded 3D endpoint/feature-centre snap, in the authored working axes. */
export function snapTranslation(document: SurfaceDocument, ids: number[], value: Vec3, radius: number, axis: string): Vec3 {
  if (!ids.length) return value;
  const chosen = new Set(ids), center: Vec3 = [0, 0, 0];
  for (const id of ids) for (let k = 0; k < 3; k++) center[k] += document.points[id][k] / ids.length;
  const moving = center.map((n, k) => n + value[k]);
  let best = radius * radius, answer = value;
  const consider = (point: Vec3) => {
    let distance = 0;
    for (let k = 0; k < 3; k++) {
      const delta = point[k] - moving[k];
      if (axis !== 'free' && !axis.includes('xyz'[k]) && Math.abs(delta) > radius * .05) return;
      distance += delta * delta;
    }
    if (distance < best) { best = distance; answer = point.map((n, k) => axis === 'free' || axis.includes('xyz'[k]) ? n - center[k] : value[k]) as Vec3; }
  };
  document.points.forEach((point, id) => { if (!chosen.has(id)) consider(point); });
  document.features.forEach(feature => { if (!feature.edited) consider(feature.center); });
  return answer;
}

export function selectionMeasure(document: SurfaceDocument, ids: number[]) {
  const scale = document.calibration.scale;
  if (ids.length === 2) return { label: 'Distance', value: new Vector3(...document.points[ids[0]]).distanceTo(new Vector3(...document.points[ids[1]])) * scale, unit: document.calibration.unit };
  if (ids.length === 3) {
    const center = new Vector3(...document.points[ids[1]]);
    const a = new Vector3(...document.points[ids[0]]).sub(center), b = new Vector3(...document.points[ids[2]]).sub(center);
    return { label: 'Angle', value: MathUtils.radToDeg(a.angleTo(b)), unit: '°' };
  }
  return undefined;
}
