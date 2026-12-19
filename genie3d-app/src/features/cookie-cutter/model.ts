import { curvePath, flattenCurve, validateCurvature } from './curves';
export type Point = [number, number];
export interface CutterSettings {
  size: number; height: number; wall: number; edge: number; rim: number;
}
export interface CutterDesign {
  version: 1; name: string; points: Point[]; settings: CutterSettings; details?: CutterDetails; curvature?: number; cornerPoints?: number[];
}
export interface DetailPath { points: Point[]; closed: boolean; corners?: number[] }
export interface CutterDetails {
  paths: DetailPath[]; mode: 'outline' | 'combined' | 'stamp'; width: number; setback: number; relief: number;
}
export const DEFAULT_DETAILS: CutterDetails = { paths: [], mode: 'combined', width: 0.8, setback: 2, relief: 3 };
export function validateDetails(details: CutterDetails | undefined): void {
  if (!details) return;
  if (!['outline', 'combined', 'stamp'].includes(details.mode) || !Array.isArray(details.paths) || details.paths.length > 160)
    throw new Error('Use at most 160 detail strokes.');
  if (details.mode !== 'outline' && !details.paths.length) throw new Error('Draw or trace a detail to make a stamp, or choose Simple cutter.');
  for (const [key, min, max] of [['width', 0.6, 2], ['setback', 0.5, 4], ['relief', 1, 6]] as const)
    if (!Number.isFinite(details[key]) || details[key] < min || details[key] > max) throw new Error(`Detail ${key} must be between ${min} and ${max} mm.`);
  let count = 0;
  for (const path of details.paths) {
    if (!path || typeof path.closed !== 'boolean' || !Array.isArray(path.points) || path.points.length < (path.closed ? 3 : 2)) throw new Error('A detail stroke needs at least two points (three for a loop).');
    count += path.points.length;
    if (count > 3000 || path.points.some(p => !Array.isArray(p) || p.length !== 2 || p.some(v => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000)))
      throw new Error('Detail strokes exceed the drawing limits (3000 points).');
    validateCurvature(0, path.corners, path.points.length);
  }
}
export const DEFAULT_SETTINGS: CutterSettings = { size: 90, height: 16, wall: 1.4, edge: 0.6, rim: 4 };
export const SETTING_LIMITS: Record<keyof CutterSettings, [number, number]> = {
  size: [20, 250], height: [8, 35], wall: [0.8, 3], edge: [0.4, 1.2], rim: [2, 8],
};
export const DRAFT_KEY = 'genie3d:cookie-cutter:v1';
export function signedArea(points: Point[]): number {
  return points.reduce((sum, p, i) => { const q = points[(i + 1) % points.length]; return sum + p[0] * q[1] - q[0] * p[1]; }, 0) / 2;
}
export function bounds(points: Point[]) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of points) { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
  return { minX, minY, maxX, maxY };
}
function orientation(a: Point, b: Point, c: Point) { return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); }
function onSegment(a: Point, b: Point, p: Point) {
  return Math.abs(orientation(a, b, p)) < 1e-7 && p[0] >= Math.min(a[0], b[0]) - 1e-7 && p[0] <= Math.max(a[0], b[0]) + 1e-7
    && p[1] >= Math.min(a[1], b[1]) - 1e-7 && p[1] <= Math.max(a[1], b[1]) + 1e-7;
}
function intersects(a: Point, b: Point, c: Point, d: Point) {
  const x = orientation(a, b, c), y = orientation(a, b, d), z = orientation(c, d, a), w = orientation(c, d, b);
  return (x * y < 0 && z * w < 0) || onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b);
}
export function validateOutline(points: Point[], maximum = 512, minimumDistance = 0.01): void {
  if (!Array.isArray(points) || points.length < 3 || points.length > maximum) throw new Error(`Use an outline with 3–${maximum} points. Increase simplification if needed.`);
  if (points.some(p => !Array.isArray(p) || p.length !== 2 || p.some(v => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000)))
    throw new Error('Outline coordinates must be within the drawing area.');
  if (Math.abs(signedArea(points)) < 25) throw new Error('The outline is too small or has no area.');
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < minimumDistance) throw new Error('Two outline points overlap. Move or remove one.');
    const previous = points[(i + points.length - 1) % points.length];
    if (onSegment(previous, a, b) || onSegment(a, b, previous)) throw new Error('The outline folds back on itself. Move or remove a point.');
    for (let j = i + 2; j < points.length; j++) {
      if (i === 0 && j === points.length - 1) continue;
      if (intersects(a, b, points[j], points[(j + 1) % points.length])) throw new Error('The outline crosses itself. Move or remove the crossing points.');
    }
  }
}
export function validateSettings(settings: CutterSettings): void {
  for (const key of Object.keys(SETTING_LIMITS) as (keyof CutterSettings)[]) {
    const [min, max] = SETTING_LIMITS[key], value = settings[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(`${key} must be between ${min} and ${max} mm.`);
  }
  if (settings.edge > settings.wall) throw new Error('The cutting edge must be no thicker than the wall.');
  if (settings.rim <= settings.wall) throw new Error('The grip rim must be wider than the wall.');
}
export function parseDesign(text: string): CutterDesign {
  if (text.length > 100_000) throw new Error('This cutter design is too large.');
  const input = JSON.parse(text);
  if (input?.version !== 1 || !input.settings || typeof input.name !== 'string') throw new Error('Choose a Genie cookie cutter design (.json).');
  validateOutline(input.points); validateSettings(input.settings); validateDetails(input.details);
  validateCurvature(input.curvature, input.cornerPoints, input.points.length);
  return { version: 1, name: input.name.slice(0, 80), points: input.points.map((p: Point) => [p[0], p[1]]), settings: {
    size: input.settings.size, height: input.settings.height, wall: input.settings.wall, edge: input.settings.edge, rim: input.settings.rim,
  }, ...(input.details ? { details: structuredClone(input.details) } : {}), ...(input.curvature !== undefined ? { curvature: input.curvature } : {}), ...(input.cornerPoints ? { cornerPoints: [...input.cornerPoints] } : {}) };
}
export function drawingOutline(points: Point[], curvature = 0, cornerPoints: number[] = [], size = 90): Point[] {
  validateOutline(points);
  const b = bounds(points), span = Math.max(b.maxX - b.minX, b.maxY - b.minY);
  // At most 0.03 mm chord error even for a tiny imported drawing enlarged to
  // 250 mm. The editor/SVG keep the analytic cubic; only solids are tessellated.
  const tolerance = Math.min(0.25, 0.03 * span / size);
  const sampled = flattenCurve(points, true, curvature, cornerPoints, tolerance);
  if (curvature) validateOutline(sampled, 4096, 1e-6);
  return sampled;
}
export function physicalOutline(points: Point[], size: number, curvature = 0, cornerPoints: number[] = []): Point[] {
  const sampled = drawingOutline(points, curvature, cornerPoints, size);
  return scaleOutline(sampled, size);
}
export function scaleOutline(sampled: Point[], size: number): Point[] {
  const b = bounds(sampled), scale = size / Math.max(b.maxX - b.minX, b.maxY - b.minY);
  // Drawing Y points down; print geometry is Z-up. Preserve image handedness.
  const result: Point[] = sampled.map(([x, y]) => [(x - (b.minX + b.maxX) / 2) * scale, ((b.minY + b.maxY) / 2 - y) * scale]);
  return signedArea(result) < 0 ? result.reverse() : result;
}
function segmentDistance(p: Point, a: Point, b: Point) {
  const dx = b[0] - a[0], dy = b[1] - a[1], denom = dx * dx + dy * dy;
  const t = denom ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / denom)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
export function simplifyOpen(points: Point[], tolerance: number): Point[] {
  const keep = new Uint8Array(points.length); keep[0] = keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [start, end] = stack.pop()!; let farthest = tolerance, index = -1;
    for (let i = start + 1; i < end; i++) { const d = segmentDistance(points[i], points[start], points[end]); if (d > farthest) { farthest = d; index = i; } }
    if (index >= 0) { keep[index] = 1; stack.push([start, index], [index, end]); }
  }
  return points.filter((_, i) => keep[i]);
}
export function simplifyClosed(points: Point[], tolerance: number): Point[] {
  if (points.length < 4) return points;
  let opposite = 1;
  for (let i = 2; i < points.length; i++) if (Math.hypot(points[i][0] - points[0][0], points[i][1] - points[0][1]) > Math.hypot(points[opposite][0] - points[0][0], points[opposite][1] - points[0][1])) opposite = i;
  return [...simplifyOpen(points.slice(0, opposite + 1), tolerance).slice(0, -1), ...simplifyOpen([...points.slice(opposite), points[0]], tolerance).slice(0, -1)];
}
export function sampleOutline(kind: 'heart' | 'star' | 'circle'): Point[] {
  if (kind === 'star') return Array.from({ length: 10 }, (_, i) => { const a = i * Math.PI / 5 - Math.PI / 2, r = i % 2 ? 190 : 410; return [500 + r * Math.cos(a), 500 + r * Math.sin(a)]; });
  if (kind === 'circle') return Array.from({ length: 80 }, (_, i) => [500 + 400 * Math.cos(i * Math.PI / 40), 500 + 400 * Math.sin(i * Math.PI / 40)]);
  return Array.from({ length: 100 }, (_, i) => { const t = i * Math.PI / 50; return [500 + 25 * 16 * Math.sin(t) ** 3, 480 - 25 * (13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t))]; });
}
export function outlineSvg(design: CutterDesign): string {
  validateSettings(design.settings); validateDetails(design.details);
  const points = physicalOutline(design.points, design.settings.size, design.curvature, design.cornerPoints), b = bounds(points);
  const w = b.maxX - b.minX, h = b.maxY - b.minY;
  const path = points.map(([x, y]) => `${(x - b.minX).toFixed(4)},${(b.maxY - y).toFixed(4)}`).join(' ');
  const source = bounds(drawingOutline(design.points, design.curvature, design.cornerPoints, design.settings.size)), scale = design.settings.size / Math.max(source.maxX - source.minX, source.maxY - source.minY);
  const transform = (points: Point[]): Point[] => points.map(([x, y]) => [(x - source.minX) * scale, (y - source.minY) * scale]);
  const details = design.details?.paths.map(stroke => `<path d="${curvePath(transform(stroke.points), stroke.closed, design.curvature, stroke.corners)}"/>`).join('') || '';
  const perimeter = design.curvature ? `<path d="${curvePath(transform(design.points), true, design.curvature, design.cornerPoints)}" fill="none" stroke="black" stroke-width="0.2"/>` : `<polygon points="${path}" fill="none" stroke="black" stroke-width="0.2"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}"><title>Cookie cutter cavity outline, millimetres</title>${perimeter}<g id="impression-lines" fill="none" stroke="#287d9c" stroke-width="${design.details?.width || 0.8}" stroke-linecap="round" stroke-linejoin="round">${details}</g></svg>`;
}
