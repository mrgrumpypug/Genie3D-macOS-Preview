import type { ReviewImage } from './batchReviewModel';
import type { SurfaceOptions } from '../surfaces/types';
export const BATCH_API = 'http://127.0.0.1:8765/batches';
export interface BatchSettings {
  steps: number; guidance: number; octree_res: number; cadfit: boolean; generate_texture: boolean; concept_model: string;
  surface_finish?: boolean; surface_finish_options?: SurfaceOptions;
}
export interface BatchItem {
  id: string; name: string; kind: 'image' | 'prompt'; status: string; progress: number; stage: string; error?: string;
  phase?: 'full' | 'concepts' | 'mesh' | string;
  seed: number; attempt: number;
  result?: { phase?: string; project?: string; glb?: string; preview?: string; concept?: string; vertex_count?: number; triangle_count?: number };
}
export interface BatchGroup {
  id: string; name: string; path: string; directory?: string; status: string; message: string; total: number; progress: number;
  input_kind: 'images' | 'prompts'; mode: 'tandem' | 'parallel'; settings: BatchSettings;
  stop_after_concepts?: boolean;
  requested_workers: number; effective_workers: number; counts: Record<string, number>; items?: BatchItem[];
}
export interface BatchCapacity {
  recommended_workers: number; estimated_capacity: number; simultaneous_workers?: number; measured_parallel: boolean; message: string;
  ram_free_mb: number; devices: { id: string; name: string; free_mb: number; total_mb: number }[];
}

export async function batchRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BATCH_API}${path}`, init);
  const body = await response.json();
  if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail || 'Batch request failed.'));
  return body;
}

/** Optional "3 | prompt" prefix overrides the common variation count. */
export function parseBatchPrompts(text: string, defaultCount = 1): { prompt: string; count: number }[] {
  if (!Number.isInteger(defaultCount) || defaultCount < 1 || defaultCount > 10000) throw new Error('Use 1–10,000 variations.');
  const definitions = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
    const repeated = /^(\d+)\s*\|\s*(.*)$/.exec(line);
    const count = repeated ? Number(repeated[1]) : defaultCount;
    const prompt = (repeated ? repeated[2] : line).trim();
    if (!prompt || prompt.length > 4000 || !Number.isInteger(count) || count < 1 || count > 10000) throw new Error('Use nonempty prompts up to 4,000 characters and 1–10,000 variations each.');
    return { prompt, count };
  });
  if (definitions.length > 10000 || definitions.reduce((total, p) => total + p.count, 0) > 100000) throw new Error('Use at most 100,000 models per group.');
  return definitions;
}

/** File references stay undecoded; only one upload is in flight at a time. */
export async function uploadBatchImages(identity: string, files: File[], onProgress: (done: number) => void, signal: AbortSignal, prepared?: Map<File, File>, reviewed?: Map<File, ReviewImage>) {
  const rejected: string[] = [];
  let accepted = 0;
  const sheets = new Map<string, string>();
  for (let index = 0; index < files.length; index++) {
    signal.throwIfAborted();
    const body = new FormData(); body.append('image', files[index]);
    const subject = prepared?.get(files[index]);
    if (subject) body.append('prepared', subject, 'subject.png');
    const item = reviewed?.get(files[index]);
    if (item) {
      body.append('upload_id', item.id);
      if (item.sheet) {
        let sheetId = sheets.get(item.sheet.id);
        if (!sheetId) {
          const upload = new FormData(); upload.append('image', item.sheet.file);
          const receipt = await batchRequest<{ id: string }>(`/${identity}/sheets`, { method: 'POST', body: upload, signal });
          sheetId = receipt.id; sheets.set(item.sheet.id, sheetId);
        }
        body.append('sheet_id', sheetId);
        body.append('bounds', JSON.stringify(item.bounds ?? [0, 0, item.sheet.width, item.sheet.height]));
        body.append('extraction_version', item.sheet.version);
      }
    }
    try { await batchRequest(`/${identity}/images`, { method: 'POST', body, signal }); accepted++; }
    catch (error) { if (signal.aborted || reviewed) throw error; rejected.push(`${files[index].name}: ${error instanceof Error ? error.message : String(error)}`); }
    onProgress(index + 1);
  }
  return { accepted, rejected };
}

export function childProjectPath(group: BatchGroup, item: BatchItem) {
  if (!item.result?.project) throw new Error('This item is not ready.');
  const dir = group.directory ? group.directory.replace(/[\\/]+$/, '') : group.path.replace(/[\\/][^\\/]+$/, '');
  const rel = item.result.project.replace(/^[\\/]+/, '');
  return dir.includes('\\') ? `${dir}\\${rel.replace(/\//g, '\\')}` : `${dir}/${rel}`;
}
