import * as THREE from 'three';
import type { ManifoldToplevel, Manifold, Mat4, Vec2 } from 'manifold-3d';
import type { GeometryPacket } from './fluidTypes';

export type SelectionTool = 'box' | 'brush' | 'lasso';
export type SelectionMode = 'replace' | 'add' | 'subtract';
export interface SelectionStroke {
  tool: SelectionTool; mode: SelectionMode; points: [number, number][]; radius: number;
  width: number; height: number; near: number; far: number;
  halfWidth: number; halfHeight: number; perspective: boolean; cameraMatrix: number[];
}
export interface SelectionInput { stroke: SelectionStroke; meshes: { id: string; geometry: GeometryPacket; interior: number }[] }
export interface SelectionResult { id: string; selected: GeometryPacket; remaining: GeometryPacket }

export function selectionVolume(wasm: ManifoldToplevel, stroke: SelectionStroke): Manifold {
  const { points, width, height, near, far, halfWidth, halfHeight } = stroke;
  if (!points.length || points.length > 1024 || !(width > 0 && height > 0 && near > 0 && far > near)
    || points.some(p => p.some(v => !Number.isFinite(v)))) throw new Error('Invalid selection stroke.');
  const convert = ([x, y]: number[]): Vec2 => [(x / width * 2 - 1) * halfWidth, (1 - y / height * 2) * halfHeight];
  const contours: Vec2[][] = [];
  if (stroke.tool === 'box') {
    const a = points[0], b = points[points.length - 1];
    contours.push([[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]].map(convert));
  } else if (stroke.tool === 'lasso') contours.push(points.map(convert));
  else {
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      contours.push(Array.from({ length: 24 }, (_, j) => convert([
        p[0] + Math.cos(j * Math.PI / 12) * stroke.radius, p[1] + Math.sin(j * Math.PI / 12) * stroke.radius,
      ])));
      if (i) {
        const a = points[i - 1], dx = p[0] - a[0], dy = p[1] - a[1], length = Math.hypot(dx, dy);
        if (length > 0) {
          const nx = -dy / length * stroke.radius, ny = dx / length * stroke.radius;
          contours.push([[a[0] + nx, a[1] + ny], [p[0] + nx, p[1] + ny], [p[0] - nx, p[1] - ny], [a[0] - nx, a[1] - ny]].map(convert));
        }
      }
    }
  }
  // Uniform winding makes overlapping brush circles/strips a union, not XOR.
  if (stroke.tool === 'brush') for (const contour of contours) {
    const area = contour.reduce((sum, p, i) => { const q = contour[(i + 1) % contour.length]; return sum + p[0] * q[1] - q[0] * p[1]; }, 0);
    if (area < 0) contour.reverse();
  }
  const cross = new wasm.CrossSection(contours, stroke.tool === 'brush' ? 'NonZero' : 'EvenOdd');
  let extrusion: Manifold | undefined, shifted: Manifold | undefined;
  try {
    const scale = stroke.perspective ? far / near : 1;
    extrusion = cross.extrude(far - near, 0, 0, [scale, scale]);
    shifted = extrusion.translate([0, 0, near]);
    const matrix = new THREE.Matrix4().fromArray(stroke.cameraMatrix).multiply(new THREE.Matrix4().makeScale(1, 1, -1));
    return shifted.transform(matrix.elements as Mat4);
  } finally { cross.delete(); extrusion?.delete(); shifted?.delete(); }
}
