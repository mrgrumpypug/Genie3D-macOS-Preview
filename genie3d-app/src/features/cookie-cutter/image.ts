import { DEFAULT_DETAILS, validateDetails, validateOutline } from './model';
import type { DetailPath, Point } from './model';
import { validateCurvature } from './curves';
export interface CutterImage { pixels: ImageData; blob: Blob; width: number; height: number }
export async function prepareCutterDrawing(image: Blob, ai: boolean, signal: AbortSignal, threshold = 160, minimumLength = 8, description = ''): Promise<{ image: CutterImage; points: Point[]; corners: number[]; paths: DetailPath[]; discarded: number; direct: boolean }> {
  const form = new FormData(); form.append('image', image, 'cookie-reference.png');
  form.append('threshold', String(threshold)); form.append('minimum_length', String(minimumLength));
  if (description) form.append('description', description.slice(0, 2000));
  const response = await fetch(`http://127.0.0.1:8765/cookie-cutter/${ai ? 'lineart' : 'trace'}`, { method: 'POST', body: form, signal });
  if (response.status === 404) throw new Error('The detailed cutter service needs the updated backend. Save your work and reopen Genie3D.');
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : `Drawing preparation failed (${response.status}).`);
  validateOutline(result.points); validateDetails({ ...DEFAULT_DETAILS, paths: result.paths });
  const corners = Array.isArray(result.corner_points) ? result.corner_points : [];
  validateCurvature(0, corners, result.points.length);
  if (!result.paths.length || typeof result.png_b64 !== 'string' || result.png_b64.length > 8_000_000) throw new Error('Drawing preparation returned no usable detail lines.');
  const bytes = Uint8Array.from(atob(result.png_b64), c => c.charCodeAt(0));
  const decoded = await decodeCutterImage(new Blob([bytes], { type: 'image/png' }));
  if (signal.aborted) throw new DOMException('Drawing preparation cancelled', 'AbortError');
  return { image: decoded, points: result.points, corners, paths: result.paths, discarded: Number(result.discarded) || 0, direct: result.method === 'direct' || result.ai === false };
}
export async function decodeCutterImage(file: Blob): Promise<CutterImage> {
  if (!file.size || file.size > 20 * 1024 * 1024) throw new Error('Choose an image smaller than 20 MB.');
  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width < 2 || bitmap.height < 2 || bitmap.width * bitmap.height > 36_000_000) throw new Error('Choose an image between 2 pixels and 36 megapixels.');
    const scale = Math.min(1, 768 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas'); canvas.width = Math.max(2, Math.round(bitmap.width * scale)); canvas.height = Math.max(2, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d', { willReadFrequently: true }); if (!context) throw new Error('Image decoding is unavailable.');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('Could not read this image.')), 'image/png'));
    return { pixels, blob, width: canvas.width, height: canvas.height };
  } finally { bitmap.close(); }
}
export async function extractCutterSubject(image: Blob, signal: AbortSignal): Promise<CutterImage> {
  const form = new FormData(); form.append('image', image, 'cookie-reference.png');
  form.append('engine_id', 'birefnet_general'); form.append('mode', 'auto');
  form.append('fill_cavities', 'true'); form.append('smooth_boundaries', 'true');
  form.append('precache_interactive', 'false');
  const response = await fetch('http://127.0.0.1:8765/segment_sam2', { method: 'POST', body: form, signal });
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : `Subject extraction failed (${response.status}).`);
  // A deterministic fallback from the generic endpoint must not be presented as an AI result.
  if (result.fallback) throw new Error('AI extraction was unavailable. Your image is unchanged; try again or use silhouette tracing.');
  if (typeof result.rgba_b64 !== 'string' || result.rgba_b64.length > 8_000_000) throw new Error('Subject extraction returned an invalid image.');
  const bytes = Uint8Array.from(atob(result.rgba_b64), c => c.charCodeAt(0));
  const decoded = await decodeCutterImage(new Blob([bytes], { type: 'image/png' }));
  if (signal.aborted) throw new DOMException('Extraction cancelled', 'AbortError');
  return decoded;
}
