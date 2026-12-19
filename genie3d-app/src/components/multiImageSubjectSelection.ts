const API = 'http://127.0.0.1:8765';

export type SubjectReviewStatus = 'pending' | 'selecting' | 'ready' | 'error';

export interface SubjectReview {
  source: File;
  selectedFile?: File;
  selectedPreviewUrl?: string;
  status: SubjectReviewStatus;
  reviewed: boolean;
  error?: string;
}

export interface ReviewPreview {
  url: string;
  sourceWidth: number;
  sourceHeight: number;
}

const reviewKeys = new WeakMap<File, string>();
let nextReviewKey = 0;
export function subjectReviewKey(file: File): string {
  let key = reviewKeys.get(file);
  if (!key) { key = `review-${++nextReviewKey}`; reviewKeys.set(file, key); }
  return key;
}

export function priorReviewsComplete(reviews: SubjectReview[], activeIndex: number): boolean {
  return reviews.slice(0, activeIndex).every(review => review.reviewed && review.status === 'ready' && Boolean(review.selectedFile));
}

export function allSubjectReviewsComplete(reviews: SubjectReview[]): boolean {
  return reviews.length >= 2 && reviews.every(review => review.reviewed && review.status === 'ready' && Boolean(review.selectedFile));
}

function cutoutName(file: File): string {
  const dot = file.name.lastIndexOf('.');
  const stem = dot > 0 ? file.name.slice(0, dot) : file.name;
  return `${stem}-subject.png`;
}

function base64PngToFile(value: string, source: File): File {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new File([bytes], cutoutName(source), { type: 'image/png', lastModified: source.lastModified });
}

async function requestSelection(source: File, fields: Record<string, string>, signal?: AbortSignal): Promise<File> {
  const form = new FormData();
  form.append('image', source, source.name);
  form.append('engine_id', 'birefnet_general');
  form.append('extraction_mode', 'whole-object');
  form.append('fill_cavities', 'true');
  form.append('strip_shadows', 'true');
  form.append('smooth_boundaries', 'true');
  form.append('min_island_area', '2000');
  form.append('max_hole_area', '50000');
  form.append('precache_interactive', 'false');
  Object.entries(fields).forEach(([key, value]) => form.append(key, value));
  const response = await fetch(`${API}/segment_sam2`, { method: 'POST', body: form, signal });
  if (!response.ok) throw new Error(`Subject selection failed (${response.status}).`);
  const result = await response.json();
  if (!result.rgba_b64) throw new Error(result.error || 'Subject selection returned no image.');
  return base64PngToFile(result.rgba_b64, source);
}

async function existingCutout(source: File, signal?: AbortSignal, force = false): Promise<File | undefined> {
  // Like the worker, preserve an existing PNG cutout instead of removing its
  // background twice. Inspection is bounded and the full bitmap closes here.
  if (!force && source.type === 'image/png') {
    const bitmap = await createImageBitmap(source);
    try {
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d');
      if (context) {
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let transparent = false, visible = false;
        for (let i = 3; i < pixels.length; i += 4) { transparent ||= pixels[i] < 255; visible ||= pixels[i] > 0; }
        if (transparent && visible) return source;
      }
    } finally { bitmap.close(); }
  }
  signal?.throwIfAborted();
  return undefined;
}

// Session-only, exact File identity: never reuse a mask for a different image.
// Bounded independently of dataset size; no decoded bitmaps or model state retained.
const selectedSubjects = new Map<File, File>();
const MAX_SELECTION_BYTES = 32 * 1024 * 1024;
function rememberSubject(source: File, selected: File) {
  selectedSubjects.delete(source);
  if (selected.size > MAX_SELECTION_BYTES) return;
  selectedSubjects.set(source, selected);
  let bytes = Array.from(selectedSubjects.values()).reduce((sum, file) => sum + file.size, 0);
  while (selectedSubjects.size > 20 || bytes > MAX_SELECTION_BYTES) {
    const oldest = selectedSubjects.keys().next().value!;
    bytes -= selectedSubjects.get(oldest)!.size;
    selectedSubjects.delete(oldest);
  }
}

export async function autoSelectSubject(source: File, signal?: AbortSignal, force = false): Promise<File> {
  signal?.throwIfAborted();
  const cached = !force && selectedSubjects.get(source);
  if (cached) return cached;
  if (force) selectedSubjects.delete(source);
  const selected = await existingCutout(source, signal, force) ?? await requestSelection(source, { mode: 'auto' }, signal);
  signal?.throwIfAborted();
  rememberSubject(source, selected);
  return selected;
}

export function reselectSubject(
  source: File,
  polygon: Array<[number, number]>,
  box: [number, number, number, number],
  signal?: AbortSignal,
): Promise<File> {
  return requestSelection(source, {
    mode: 'lasso',
    polygon: JSON.stringify(polygon),
    box: JSON.stringify(box),
  }, signal);
}

export async function createReviewPreview(file: File, preserveTransparency: boolean, size = 1024): Promise<ReviewPreview> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, size / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Subject preview canvas is unavailable.');
    context.drawImage(bitmap, 0, 0, width, height);
    const mimeType = preserveTransparency ? 'image/png' : 'image/jpeg';
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
      value => value ? resolve(value) : reject(new Error('Could not create subject preview.')),
      mimeType,
      preserveTransparency ? undefined : 0.88,
    ));
    return { url: URL.createObjectURL(blob), sourceWidth: bitmap.width, sourceHeight: bitmap.height };
  } finally {
    bitmap.close();
  }
}
