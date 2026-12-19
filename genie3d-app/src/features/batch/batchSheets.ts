import { batchRequest } from './batchApi';
import type { ReviewImage } from './batchReviewModel';

export type RegionBounds = [number, number, number, number];
export interface SheetSource {
  id: string; file: File; width: number; height: number; version: string; warnings: string[]; normalize?: boolean;
}
export interface SheetDetection {
  width: number; height: number; regions: RegionBounds[]; version: string; warnings: string[]; orientation?: number;
}
export async function detectSheet(file: File, signal: AbortSignal): Promise<SheetDetection> {
  const body = new FormData(); body.append('image', file);
  return batchRequest('/detect-sheet', { method: 'POST', body, signal });
}
export function sheetChildren(item: ReviewImage, result: SheetDetection): ReviewImage[] {
  const sheet: SheetSource = { id: item.sheet?.id ?? item.id, file: item.sheet?.file ?? item.file,
    width: result.width, height: result.height, version: result.version, warnings: result.warnings, normalize: (result.orientation ?? 1) !== 1 };
  if (!result.regions.length) return [{ ...item, sheet, sheetChecked: true,
    selectionStatus: 'error', selectionError: result.warnings.join(' ') || 'No clear subjects. Edit sheet regions or keep as one image.' }];
  // Single subjects retain the existing full-resolution input and framing.
  if (result.regions.length === 1) return [{ id: item.id, file: sheet.file, included: item.included, sheetChecked: true, sheet }];
  return result.regions.map(bounds => ({ id: crypto.randomUUID(), file: sheet.file, included: item.included,
    sheetChecked: true, sheet, bounds }));
}
export async function cropSheet(sheet: SheetSource, bounds: RegionBounds, signal: AbortSignal): Promise<File> {
  const bitmap = await createImageBitmap(sheet.file, { imageOrientation: 'from-image' });
  try {
    signal.throwIfAborted();
    const [x0, y0, x1, y1] = bounds;
    if (bitmap.width !== sheet.width || bitmap.height !== sheet.height ||
      x0 < 0 || y0 < 0 || x1 > bitmap.width || y1 > bitmap.height || x1 <= x0 || y1 <= y0) throw new Error('Invalid sheet region. Adjust its bounds.');
    const canvas = document.createElement('canvas');
    canvas.width = x1-x0; canvas.height = y1-y0;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Cannot prepare sheet crop.');
    ctx.drawImage(bitmap, x0, y0, x1-x0, y1-y0, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('Could not encode region.')), 'image/png'));
    canvas.width = canvas.height = 0;
    signal.throwIfAborted();
    return new File([blob], `${sheet.file.name.replace(/\.[^.]+$/, '')}-${x0}-${y0}.png`, { type: 'image/png' });
  } finally { bitmap.close(); }
}

export async function validateSheetSubject(file: File, width: number, height: number, signal: AbortSignal) {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  try {
    signal.throwIfAborted();
    if (bitmap.width !== width || bitmap.height !== height) throw new Error('Selected subject dimensions do not match its region. Retry selection.');
    // Inspect small tiles, not a second full-resolution RGBA allocation.
    canvas.width = canvas.height = 256;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Cannot inspect the selected subject.');
    for (let y = 0; y < height; y += 256) for (let x = 0; x < width; x += 256) {
      context.clearRect(0, 0, 256, 256);
      context.drawImage(bitmap, x, y, Math.min(256, width-x), Math.min(256, height-y), 0, 0, Math.min(256, width-x), Math.min(256, height-y));
      const pixels = context.getImageData(0, 0, 256, 256).data;
      for (let offset = 3; offset < pixels.length; offset += 4) if (pixels[offset]) return;
    }
    throw new Error('Subject selection is empty. Adjust the region or retry selection.');
  } finally { bitmap.close(); canvas.width = canvas.height = 0; }
}

/** Serial detection, with identity checks at the state boundary to discard late replies. */
export class BatchSheetDetection {
  private images: ReviewImage[] = [];
  private running = false;
  private enabled = false;
  private disposed = false;
  private blocked = false;
  private completed = new Set<string>();
  private controller = new AbortController();
  private replace: (item: ReviewImage, children: ReviewImage[]) => void;
  private detect: typeof detectSheet;
  constructor(replace: (item: ReviewImage, children: ReviewImage[]) => void, detect = detectSheet) {
    this.replace = replace; this.detect = detect;
  }
  sync(images: ReviewImage[], enabled: boolean) {
    this.images = images; this.enabled = enabled;
    if (!images.some(item => item.included && item.selectionError?.includes('Detection paused'))) this.blocked = false;
    void this.run();
  }
  private async run() {
    if (this.running || this.disposed) return;
    this.running = true;
    try {
      while (this.enabled && !this.disposed && !this.blocked) {
        const item = this.images.find(item => item.included && !item.sheetChecked && !this.completed.has(item.id));
        if (!item) break;
        this.completed.add(item.id);
        try {
          const result = await this.detect(item.file, this.controller.signal);
          if (!this.disposed) this.replace(item, sheetChildren(item, result));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.blocked = /hardware|memory|409|429|503|quota|disk full/i.test(message);
          if (!this.disposed) this.replace(item, [{ ...item, sheetChecked: true, selectionStatus: 'error',
            selectionError: `${message} ${this.blocked ? 'Detection paused. ' : ''}Use Sheet regions to retry or keep one image.` }]);
        }
      }
    } finally { this.running = false; }
  }
  dispose() { this.disposed = true; this.controller.abort(); }
}
