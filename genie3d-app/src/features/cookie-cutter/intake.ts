export type CutterInput = { kind: 'image'; file: File } | { kind: 'prompt'; prompt: string; modelId: string };

export function cutterImageFile(files: File[]): File {
  if (files.length !== 1) throw new Error('Choose one image for your cookie cutter.');
  const file = files[0];
  if (!file.size || file.size > 20 * 1024 * 1024) throw new Error('Choose an image smaller than 20 MB.');
  return file;
}

/** Reuse the local image-model lifecycle; never enter reconstruction or its project store. */
export async function generateCutterImage(input: Extract<CutterInput, { kind: 'prompt' }>, signal: AbortSignal): Promise<File> {
  const prompt = input.prompt.trim();
  if (!prompt || prompt.length > 2000) throw new Error('Describe your cookie cutter in 1–2000 characters.');
  if (!input.modelId.trim()) throw new Error('Choose an image model for your cookie cutter.');
  if (signal.aborted) throw new DOMException('Generation cancelled', 'AbortError');
  const form = new FormData();
  form.append('prompt', `Flat two-dimensional solid black silhouette of ${prompt}. One connected filled shape for a cookie cutter, pure white background, strong recognizable outer contour, simple broad shapes. No shading, no perspective, no internal lines, no lettering, no border, no photograph, no 3D render.`);
  form.append('model_id', input.modelId); form.append('view_mode', 'auto'); form.append('enable_view_optimizer', 'false');
  const response = await fetch('http://127.0.0.1:8765/text2image', { method: 'POST', body: form, signal });
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : typeof result.detail === 'string' ? result.detail : `Cutter image generation failed (${response.status}).`);
  if (signal.aborted) throw new DOMException('Generation cancelled', 'AbortError');
  if (typeof result.image_b64 !== 'string' || !result.image_b64 || result.image_b64.length > 28_000_000) throw new Error('The image model did not return a usable cutter image.');
  const bytes = Uint8Array.from(atob(result.image_b64), c => c.charCodeAt(0));
  return new File([bytes], 'Cookie cutter prompt.png', { type: 'image/png' });
}
