import type { Point } from './model';

export const DEFAULT_CURVATURE = 0.8;
export interface CurveSpan { a: Point; c1: Point; c2: Point; b: Point; index: number }
export function validateCurvature(amount = 0, corners: number[] = [], count = 0) {
  if (!Number.isFinite(amount) || amount < 0 || amount > 1) throw new Error('Curve smoothing must be between 0 and 100%.');
  if (!Array.isArray(corners) || corners.length > count || corners.some(i => !Number.isInteger(i) || i < 0 || i >= count) || new Set(corners).size !== corners.length)
    throw new Error('Sharp corner indices must refer to existing points.');
}
/** Cubics interpolate every editable anchor. Limited symmetric handles keep
 * tangent continuity without the long overshoots of uniform Catmull–Rom. */
export function curveSpans(points: Point[], closed: boolean, amount = 0, corners: number[] = []): CurveSpan[] {
  validateCurvature(amount, corners, points.length);
  if (points.length < 2) return [];
  const sharp = new Set(corners), n = points.length;
  const handles = points.map((p, i): Point => {
    if (!amount || sharp.has(i)) return [0, 0];
    const before = points[(i + n - 1) % n], after = points[(i + 1) % n];
    const u: Point = [p[0] - before[0], p[1] - before[1]], v: Point = [after[0] - p[0], after[1] - p[1]];
    const lu = Math.hypot(...u), lv = Math.hypot(...v);
    if (!closed && (i === 0 || i === n - 1)) { const d = i === 0 ? v : u; return [d[0] * amount / 3, d[1] * amount / 3]; }
    if (lu < 1e-6 || lv < 1e-6) return [0, 0];
    const direction: Point = [u[0] / lu + v[0] / lv, u[1] / lu + v[1] / lv], length = Math.hypot(...direction);
    const scale = length > 1e-6 ? Math.min(lu, lv) * amount / (3 * length) : 0;
    return [direction[0] * scale, direction[1] * scale];
  });
  return Array.from({ length: closed ? n : n - 1 }, (_, i) => {
    const j = (i + 1) % n, a = points[i], b = points[j];
    return { a, b, c1: [a[0] + handles[i][0], a[1] + handles[i][1]], c2: [b[0] - handles[j][0], b[1] - handles[j][1]], index: i };
  });
}
const middle = (a: Point, b: Point): Point => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
function distance(p: Point, a: Point, b: Point) {
  const x = b[0] - a[0], y = b[1] - a[1], l = x * x + y * y;
  const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * x + (p[1] - a[1]) * y) / l)) : 0;
  return Math.hypot(p[0] - a[0] - t * x, p[1] - a[1] - t * y);
}
export function flattenSpan(span: CurveSpan, tolerance = 0.25): Point[] {
  if (!Number.isFinite(tolerance) || tolerance <= 0) throw new Error('Invalid curve sampling tolerance.');
  const result: Point[] = [span.a];
  const visit = (a: Point, c1: Point, c2: Point, b: Point, depth: number) => {
    if (depth >= 12 || Math.max(distance(c1, a, b), distance(c2, a, b)) <= tolerance) { result.push(b); return; }
    const p = middle(a, c1), q = middle(c1, c2), r = middle(c2, b), u = middle(p, q), v = middle(q, r), m = middle(u, v);
    visit(a, p, u, m, depth + 1); visit(m, v, r, b, depth + 1);
  };
  visit(span.a, span.c1, span.c2, span.b, 0); return result;
}
export function flattenCurve(points: Point[], closed: boolean, amount = 0, corners: number[] = [], tolerance = 0.25): Point[] {
  if (!amount) { validateCurvature(amount, corners, points.length); return points; }
  const result: Point[] = [];
  for (const span of curveSpans(points, closed, amount, corners)) {
    const samples = flattenSpan(span, tolerance); result.push(...samples.slice(0, -1));
    if (result.length > 8192) throw new Error('This curve is too complex. Simplify the drawing.');
  }
  if (!closed && points.length) result.push(points[points.length - 1]);
  return result;
}
export function curvePath(points: Point[], closed: boolean, amount = 0, corners: number[] = []): string {
  if (!points.length) return '';
  const coordinate = (p: Point) => p.map(v => Number(v.toFixed(5))).join(',');
  const spans = curveSpans(points, closed, amount, corners);
  return `M ${coordinate(points[0])} ${spans.map(s => amount ? `C ${coordinate(s.c1)} ${coordinate(s.c2)} ${coordinate(s.b)}` : `L ${coordinate(s.b)}`).join(' ')}${closed ? ' Z' : ''}`;
}
export function nearestCurveSegment(point: Point, points: Point[], closed: boolean, amount = 0, corners: number[] = []) {
  let best = { index: 0, distance: Infinity, point };
  for (const span of curveSpans(points, closed, amount, corners)) {
    const samples = flattenSpan(span, 0.5);
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1], b = samples[i], dx = b[0] - a[0], dy = b[1] - a[1];
      const t = Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
      const p: Point = [a[0] + t * dx, a[1] + t * dy], d = Math.hypot(point[0] - p[0], point[1] - p[1]);
      if (d < best.distance) best = { index: span.index, distance: d, point: p };
    }
  }
  return best;
}
export const insertCornerIndex = (corners: number[], after: number) => corners.map(i => i > after ? i + 1 : i);
export const removeCornerIndex = (corners: number[], removed: number) => corners.filter(i => i !== removed).map(i => i > removed ? i - 1 : i);
