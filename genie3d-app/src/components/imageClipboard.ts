/** Clipboard image encoding shared by the omnibox and read-only document previews. */
export async function fileToPngBlob(file: Blob): Promise<Blob> {
  if (file.type === 'image/png') return file;
  let bitmap: ImageBitmap | null = null;
  let url = '';
  const canvas = document.createElement('canvas');
  try {
    let image: CanvasImageSource;
    try {
      bitmap = await createImageBitmap(file);
      canvas.width = bitmap.width; canvas.height = bitmap.height; image = bitmap;
    } catch {
      url = URL.createObjectURL(file);
      const fallback = new Image(); fallback.src = url;
      await fallback.decode();
      canvas.width = fallback.naturalWidth; canvas.height = fallback.naturalHeight; image = fallback;
    }
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image clipboard encoding is unavailable.');
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Could not encode the image.')), 'image/png'));
  } finally {
    bitmap?.close();
    if (url) URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}

export async function copyImageToClipboard(read: () => Promise<Blob>) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('Image copying is unavailable in this window.');
  // Start the clipboard call during the user gesture; the bytes may resolve later.
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': read().then(fileToPngBlob) })]);
}
