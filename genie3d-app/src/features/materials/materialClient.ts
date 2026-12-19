export const MATERIAL_API = 'http://127.0.0.1:8765';

export type SemanticMaterialClass =
  | 'unclassified'
  | 'fur'
  | 'metal'
  | 'painted_metal'
  | 'plastic'
  | 'glass'
  | 'rubber'
  | 'wood'
  | 'fabric'
  | 'skin';

export interface SemanticMaterialPreset {
  id: Exclude<SemanticMaterialClass, 'unclassified'>;
  label: string;
  roughness: number;
  metallic: number;
  opacity: number;
  relief: number;
}

export const SEMANTIC_MATERIAL_PRESETS: readonly SemanticMaterialPreset[] = [
  { id: 'fur', label: 'Fur', roughness: 0.86, metallic: 0.0, opacity: 1.0, relief: 0.65 },
  { id: 'metal', label: 'Metal', roughness: 0.20, metallic: 0.90, opacity: 1.0, relief: 0.0 },
  { id: 'painted_metal', label: 'Painted Metal', roughness: 0.20, metallic: 0.80, opacity: 1.0, relief: 0.0 },
  { id: 'plastic', label: 'Plastic', roughness: 0.42, metallic: 0.0, opacity: 1.0, relief: 0.0 },
  { id: 'glass', label: 'Glass', roughness: 0.04, metallic: 0.0, opacity: 0.38, relief: 0.0 },
  { id: 'rubber', label: 'Rubber', roughness: 0.90, metallic: 0.0, opacity: 1.0, relief: 0.10 },
  { id: 'wood', label: 'Wood', roughness: 0.68, metallic: 0.0, opacity: 1.0, relief: 0.20 },
  { id: 'fabric', label: 'Fabric', roughness: 0.82, metallic: 0.0, opacity: 1.0, relief: 0.30 },
  { id: 'skin', label: 'Skin', roughness: 0.55, metallic: 0.0, opacity: 1.0, relief: 0.08 },
];

export interface MaterialRegion {
  id: number;
  name: string;
  base_color: number[];
  origin: 'reference' | 'inferred';
  roughness?: number;
  metallic?: number;
  material_class?: string;
  material_label?: string;
  clean_color?: number[];
  opacity?: number;
  relief?: number;
  overrides: {
    base_color?: number[];
    roughness?: number;
    metallic?: number;
    material_class?: string;
    opacity?: number;
    relief?: number;
    clean_mode?: boolean;
  };
}

export interface MaterialSurfaceHit { face: number; position: number[]; extent: number }
export interface MaterialStroke { face: number; position: number[]; radius: number; region: number }

export interface MaterialDocument {
  version: number;
  revision: number;
  quality: string;
  camera: Record<string, unknown>;
  regions: MaterialRegion[];
  coverage: { observed_fraction: number; inferred_fraction: number; uncovered_fraction: number };
  images: { reference: string; reference_regions: string; region_atlas: string };
}

export async function materialRequest(path: string, form: FormData, signal?: AbortSignal) {
  const response = await fetch(`${MATERIAL_API}/materials/${path}`, { method: 'POST', body: form, signal });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(typeof body.detail === 'string' ? body.detail : 'Material operation failed');
  }
  return response.json();
}

export function materialStage(message: string): string | undefined {
  if (/proposal ready/i.test(message)) return 'Material proposal ready for review.';
  if (/checkpoint.*normals|smooth normals recovered/i.test(message)) return 'Recovered original surface shading.';
  if (/fitting reference camera|camera fit/i.test(message)) return 'Aligning the reference with the surface…';
  if (/UV unwrap|UV charts|unwrapping/i.test(message)) return 'Preparing surface charts…';
  if (/loading|checkpoint streaming/i.test(message)) return 'Loading the material model…';
  if (/estimating reference|surface estimation active/i.test(message)) return 'Estimating surface colors and physical properties…';
  if (/generating.*views|geometry-conditioned|unseen surfaces/i.test(message)) return 'Generating appearance for hidden surfaces…';
  if (/classifying.*material|semantic.*classif/i.test(message)) return 'Classifying semantic materials…';
  if (/propagat.*region/i.test(message)) return 'Propagating semantic materials across 3D topology…';
  if (/synthesiz.*clean|clean.*appearance|clean.*pbr/i.test(message)) return 'Synthesizing clean semantic PBR materials…';
  if (/rebuild.*topology|topology.*rebuild|3d.*topology|taubin|micro-relief/i.test(message)) return 'Rebuilding 3D material topology…';
  if (/baking|model released/i.test(message)) return 'Applying reconstructed materials to the surface…';
  if (/appearance regions/i.test(message)) return 'Finding editable surface regions…';
  return undefined;
}

export function waitForMaterials(jobId: string, onMessage: (message: string) => void, signal: AbortSignal): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const events = new EventSource(`${MATERIAL_API}/status/${encodeURIComponent(jobId)}`);
    let finished = false;
    const close = () => { events.close(); signal.removeEventListener('abort', abort); };
    const abort = () => {
      if (finished) return;
      finished = true;
      close();
      void fetch(`${MATERIAL_API}/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }).catch(() => {});
      reject(new DOMException('Material operation cancelled', 'AbortError'));
    };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    events.onmessage = async event => {
      if (finished) return;
      try {
        const data = JSON.parse(event.data);
        if (data.log) {
          const message = materialStage(data.log);
          if (message) onMessage(message);
        }
        if (!data.done) return;
        finished = true;
        close();
        if (data.error) throw new Error(data.error);
        const response = await fetch(`${MATERIAL_API}/download/${encodeURIComponent(jobId)}`, { signal });
        if (!response.ok) throw new Error('Material result could not be downloaded');
        resolve(await response.blob());
      } catch (error) { finished = true; close(); reject(error); }
    };
    events.onerror = () => {
      if (finished) return;
      // A lost status stream must not strand its GPU worker.
      abort();
    };
  });
}

export const dataImage = (base64: string) => `data:image/png;base64,${base64}`;

export async function loadImage(source: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = source;
  await image.decode();
  return image;
}

export const colorHex = (color: number[]) => `#${color.map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
export const hexColor = (hex: string) => [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
