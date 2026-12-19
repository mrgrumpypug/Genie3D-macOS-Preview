import { bounds, signedArea, simplifyClosed, validateOutline } from './model';
import type { Point } from './model';
export type TraceMode = 'auto' | 'alpha' | 'dark' | 'light';
export interface TraceResult { points: Point[]; discarded: number; mode: Exclude<TraceMode, 'auto'> }

function automaticTraceMode(data: Uint8ClampedArray, width: number, height: number, threshold: number): Exclude<TraceMode, 'auto'> {
  let border = 0, dark = 0, transparent = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x > 0 && x < width - 1 && y > 0 && y < height - 1) continue;
      const offset = (y * width + x) * 4;
      border++;
      if (data[offset + 3] < threshold) transparent++;
      else if (luminance(data, offset) < threshold) dark++;
    }
  }
  if (transparent >= border * 0.2) return 'alpha';
  return dark > (border - transparent) / 2 ? 'light' : 'dark';
}

function luminance(data: Uint8ClampedArray, offset: number): number {
  return 0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2];
}

/** Pixel-grid contours, independent of AI. Holes are intentionally ignored for a single cavity. */
export function traceMask(data: Uint8ClampedArray, width: number, height: number, mode: TraceMode, threshold: number): TraceResult {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2 || width > 768 || height > 768 || data.length !== width * height * 4)
    throw new Error('The tracing image must be between 2 and 768 pixels per side.');
  if (!Number.isFinite(threshold) || threshold < 1 || threshold > 254) throw new Error('Choose a threshold between 1 and 254.');
  const count = width * height, mask = new Uint8Array(count);
  const resolved = mode === 'auto' ? automaticTraceMode(data, width, height, threshold) : mode;
  for (let i = 0; i < count; i++) {
    const a = data[4 * i + 3], l = luminance(data, 4 * i);
    mask[i] = Number(resolved === 'alpha' ? a >= threshold : a >= 128 && (resolved === 'dark' ? l < threshold : l > threshold));
  }
  const labels = new Int32Array(count), queue = new Int32Array(count); let label = 0, largest = 0, best = 0, components = 0;
  for (let start = 0; start < count; start++) {
    if (!mask[start] || labels[start]) continue;
    label++; let head = 0, tail = 1; queue[0] = start; labels[start] = label;
    while (head < tail) {
      const p = queue[head++], x = p % width;
      for (const q of [x ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width])
        if (q >= 0 && q < count && mask[q] && !labels[q]) { labels[q] = label; queue[tail++] = q; }
    }
    if (tail >= 4) components++;
    if (tail > best) { best = tail; largest = label; }
  }
  if (best < 16) throw new Error('No usable silhouette found. Try a different trace mode or threshold.');
  if (best > count * 0.97) throw new Error('The trace covers almost the entire image. Try the opposite trace mode.');
  // Directed pixel edges form exterior and hole loops. Trace once, retaining only the largest exterior.
  const stride = width + 1, edges = new Map<number, number[]>();
  const add = (a: number, b: number) => { const list = edges.get(a); if (list) list.push(b); else edges.set(a, [b]); };
  const belongs = (x: number, y: number) => x >= 0 && x < width && y >= 0 && y < height && labels[y * width + x] === largest;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (belongs(x, y)) {
    const a = y * stride + x, b = a + 1, c = b + stride, d = a + stride;
    if (!belongs(x, y - 1)) add(a, b); if (!belongs(x + 1, y)) add(b, c);
    if (!belongs(x, y + 1)) add(c, d); if (!belongs(x - 1, y)) add(d, a);
  }
  let result: Point[] = [], area = 0;
  while (edges.size) {
    const start = edges.keys().next().value!; let current = start; const loop: Point[] = [];
    do {
      loop.push([current % stride, Math.floor(current / stride)]);
      const next = edges.get(current); if (!next?.length) throw new Error('The silhouette has a touching corner. Adjust the threshold.');
      const target = next.pop()!; if (!next.length) edges.delete(current); current = target;
    } while (current !== start);
    const candidate = Math.abs(signedArea(loop)); if (candidate > area) { result = loop; area = candidate; }
  }
  const b = bounds(result), scale = 840 / Math.max(b.maxX - b.minX, b.maxY - b.minY);
  result = result.map(([x, y]) => [500 + (x - (b.minX + b.maxX) / 2) * scale, 500 + (y - (b.minY + b.maxY) / 2) * scale]);
  return { points: result, discarded: Math.max(0, components - 1), mode: resolved };
}
export function prepareOutline(raw: Point[], tolerance: number): Point[] {
  if (!Number.isFinite(tolerance) || tolerance < 0.5 || tolerance > 20) throw new Error('Invalid simplification.');
  const points = simplifyClosed(raw, tolerance); validateOutline(points); return points;
}
