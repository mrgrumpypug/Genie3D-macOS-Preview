const MAX_IMAGES = 20;
const MAX_FILE_BYTES = 32 * 1024 * 1024;

export { MAX_IMAGES, MAX_FILE_BYTES };

const contentKeys = new WeakMap<File, string>();

// Older project archives served JPEG/WebP assets as generic binary data.
// Preserve explicit media types; repair missing/generic metadata from known extensions.
export function normalizeImageFile(file: File): File {
  if (file.type && file.type !== 'application/octet-stream') return file;
  const extension = file.name.split('.').pop()?.toLowerCase();
  const type = extension === 'png' ? 'image/png' : extension === 'jpg' || extension === 'jpeg'
    ? 'image/jpeg' : extension === 'webp' ? 'image/webp' : undefined;
  if (!type) return file;
  const normalized = new File([file], file.name, { type, lastModified: file.lastModified });
  const key = contentKeys.get(file);
  if (key) contentKeys.set(normalized, key);
  return normalized;
}

// Clipboard File names and timestamps are synthesized on every delivery.
// Resolve identity from bytes before committing a batch to React state.
export async function identifyImageFiles(incoming: File[]): Promise<File[]> {
  const accepted = incoming.map(normalizeImageFile).filter(file => file.type.startsWith('image/') && file.size <= MAX_FILE_BYTES);
  for (const file of accepted) {
    if (contentKeys.has(file)) continue;
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    contentKeys.set(file, Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(''));
  }
  return accepted;
}

function identity(file: File): string {
  return contentKeys.get(file) || `${file.name}\u0000${file.size}\u0000${file.lastModified}`;
}

export function imageIntakeRoute(count: number): 'none' | 'single' | 'multiview' {
  if (count === 1) return 'single';
  if (count >= 2 && count <= MAX_IMAGES) return 'multiview';
  return 'none';
}

export function appendMultiImageFiles(current: File[], incoming: File[], maxImages = MAX_IMAGES) {
  incoming = incoming.map(normalizeImageFile);
  const known = new Set(current.map(identity));
  const images = incoming.filter(file => {
    const key = identity(file);
    if (!file.type.startsWith('image/') || file.size > MAX_FILE_BYTES || known.has(key)) return false;
    known.add(key);
    return true;
  });
  const files = [...current, ...images].slice(0, maxImages);
  let error = '';
  if (incoming.some(file => file.type.startsWith('image/') && file.size > MAX_FILE_BYTES)) {
    error = 'Each image must be smaller than 32 MiB.';
  } else if (current.length + images.length > maxImages) {
    error = `Use at most ${maxImages} images.`;
  } else if (images.length !== incoming.length && incoming.some(file => !file.type.startsWith('image/'))) {
    error = 'Only PNG, JPEG, and WebP images are supported.';
  }
  return { files, added: files.length - current.length, error };
}

export async function createBoundedPreview(file: File, size = 512): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, size / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image preview canvas is unavailable.');
    context.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
      value => value ? resolve(value) : reject(new Error('Could not create image preview.')),
      'image/jpeg',
      0.82,
    ));
    return URL.createObjectURL(blob);
  } finally {
    bitmap.close();
  }
}
