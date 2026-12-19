import { parseBatchPrompts } from './batchApi';
import type { BatchGroup, BatchItem, BatchSettings } from './batchApi';
import type { SheetSource, RegionBounds } from './batchSheets';

export const REVIEW_PAGE_SIZE = 48;
export const DEFAULT_BATCH_SETTINGS: BatchSettings = { steps: 40, guidance: 6, octree_res: 256, cadfit: false, generate_texture: false, concept_model: 'flux2-klein-4b' };
export interface ReviewImage { id: string; file: File; included: boolean; preparedFile?: File; selectionStatus?: 'selecting' | 'ready' | 'error'; selectionError?: string;
  sheetChecked?: boolean; sheet?: SheetSource; bounds?: RegionBounds; cropped?: boolean }
export interface ReviewPrompt { id: string; prompt: string; count: number }
export interface BatchReviewDraft {
  id: string; kind: 'images' | 'prompts'; name: string;
  images: ReviewImage[]; prompts: ReviewPrompt[]; selectedId: string | null;
  settings: BatchSettings; mode: 'tandem' | 'parallel'; workers: number; manualOverride: boolean;
  groupId: string | null; copyCursor: number;
  promptSubmissionKey?: string;
}
const identity = () => crypto.randomUUID();
export function stageBatchImages(current: File[], incoming: File[]) {
  const key = (file: File) => `${file.webkitRelativePath || file.name}\u0000${file.size}\u0000${file.lastModified}`;
  const known = new Set(current.map(key));
  const valid = incoming.filter(file => /\.(png|jpe?g|webp)$/i.test(file.name) && file.size <= 32 * 1024 * 1024);
  const added = valid.filter(file => { const value = key(file); if (known.has(value)) return false; known.add(value); return true; });
  const overflow = current.length + added.length > 100000;
  return { files: [...current, ...added].slice(0, 100000), error: overflow ? 'Use at most 100,000 images.' : valid.length !== incoming.length ? 'Use PNG, JPEG or WebP images up to 32 MiB.' : '' };
}
export function reviewImages(files: File[]): ReviewImage[] {
  return files.filter(file => /\.(png|jpe?g|webp)$/i.test(file.name) && file.size <= 32 * 1024 * 1024)
    .map(file => ({ id: identity(), file, included: true }));
}
export function reviewPrompts(text: string): ReviewPrompt[] {
  return parseBatchPrompts(text).map(row => ({ ...row, id: identity() }));
}
export function deriveBatchGroupName(input: {
  kind: 'images' | 'prompts';
  prompts?: Array<{ prompt: string }>;
  images?: Array<{ file: File }>;
  currentName?: string;
}): string {
  const existing = (input.currentName || '').trim();
  if (existing && existing.toLowerCase() !== 'batch project') return existing.slice(0, 120);
  let raw = '';
  if (input.kind === 'prompts') {
    const first = input.prompts?.find(row => row.prompt.trim())?.prompt.trim() || '';
    raw = first.split(/\r?\n|\s+[—–-]\s+|,/)[0]?.trim() || first;
  } else {
    const first = input.images?.[0]?.file?.name || '';
    raw = first.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  }
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return 'Batch project';
  if (normalized.length <= 48) return normalized;
  const clipped = normalized.slice(0, 48).replace(/\s+\S*$/, '').trim();
  return clipped || normalized.slice(0, 48).trim();
}

export function createBatchReview(input: File[] | string): BatchReviewDraft {
  const images = Array.isArray(input) ? reviewImages(input) : [];
  const prompts = typeof input === 'string' ? reviewPrompts(input) : [];
  const kind = typeof input === 'string' ? 'prompts' : 'images';
  return { id: identity(), kind, name: deriveBatchGroupName({ kind, images, prompts }),
    images, prompts, selectedId: images[0]?.id ?? prompts[0]?.id ?? null, settings: { ...DEFAULT_BATCH_SETTINGS },
    mode: 'tandem', workers: 2, manualOverride: false, groupId: null, copyCursor: 0 };
}

export function hydrateBatchReviewDraft(group: BatchGroup, focusItemId?: string | null): BatchReviewDraft {
  return {
    id: group.id,
    kind: group.input_kind,
    name: group.name || 'Batch project',
    images: [],
    prompts: [],
    selectedId: focusItemId ?? group.items?.[0]?.id ?? null,
    settings: { ...DEFAULT_BATCH_SETTINGS, ...group.settings },
    mode: group.mode === 'parallel' ? 'parallel' : 'tandem',
    workers: group.requested_workers || group.effective_workers || 2,
    manualOverride: false,
    groupId: group.id,
    copyCursor: 0,
  };
}

export function shouldOpenBatchItemInViewport(group: BatchGroup, item: BatchItem | undefined): boolean {
  if (!item) return false;
  if (item.status === 'SUCCEEDED' && Boolean(item.result?.project)) return true;
  if (item.phase === 'mesh' && ['RUNNING', 'QUEUED', 'FAILED', 'CANCELLED'].includes(item.status)) return true;
  if (!group.stop_after_concepts && group.input_kind === 'images' && ['RUNNING', 'QUEUED', 'SUCCEEDED'].includes(item.status)) return true;
  return false;
}
export function batchReviewCount(draft: BatchReviewDraft) {
  return draft.kind === 'images' ? draft.images.filter(item => item.included).length : draft.prompts.reduce((sum, item) => sum + item.count, 0);
}
export function validateBatchReview(draft: BatchReviewDraft): string {
  if (!draft.name.trim()) return 'Name this collection before starting.';
  const count = batchReviewCount(draft);
  if (!count) return 'Include an image or add a prompt before starting.';
  if (count > 100000) return 'Use at most 100,000 models per collection.';
  if (draft.prompts.length > 10000) return 'Use at most 10,000 prompts.';
  if (draft.kind === 'prompts' && draft.prompts.some(row => !row.prompt.trim() || row.prompt.length > 4000 || !Number.isInteger(row.count) || row.count < 1 || row.count > 10000)) return 'Each prompt needs text (up to 4,000 characters) and 1–10,000 variations.';
  if (draft.mode === 'parallel' && draft.manualOverride && (!Number.isInteger(draft.workers) || draft.workers < 1 || draft.workers > 8)) return 'Choose 1–8 workers.';
  return '';
}

export function batchItemStatusLabel(status: string): string | undefined {
  switch (status) {
    case 'QUEUED': return 'Queued';
    case 'FAILED': return 'Failed';
    case 'CANCELLED': return 'Cancelled';
    default: return undefined;
  }
}

export function batchItemHasPreview(item: Pick<BatchItem, 'kind' | 'status' | 'progress' | 'stage' | 'phase' | 'result'>): boolean {
  if (item.result?.preview || item.status === 'SUCCEEDED' || item.status === 'CONCEPT_READY') return true;
  if (item.kind === 'image') return true;
  if (item.phase === 'mesh') return true;
  if (item.status !== 'RUNNING') return false;
  return item.progress >= 0.12 || item.stage === 'Concept image ready';
}

export function hasConceptReadyItems(group: BatchGroup | null): boolean {
  if (!group) return false;
  if ((group.counts?.CONCEPT_READY ?? 0) > 0) return true;
  return Boolean(group.items?.some(item => item.status === 'CONCEPT_READY'));
}

export function isAwaiting3D(group: BatchGroup | null): boolean {
  if (!group) return false;
  if (group.status === 'AWAITING_3D') return true;
  return !['RUNNING', 'WAITING', 'PAUSING', 'CANCELLING'].includes(group.status)
    && !(group.status === 'PAUSED' && (group.counts.QUEUED || group.counts.CANCELLED)) && hasConceptReadyItems(group);
}

export function simultaneousWorkerLimit(capacity: { simultaneous_workers?: number; estimated_capacity?: number } | null): number {
  if (!capacity) return 0;
  const raw = capacity.simultaneous_workers ?? capacity.estimated_capacity ?? 0;
  return Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
}

export function resolveExecutionPlan(mode: 'tandem' | 'parallel', capacity: { simultaneous_workers?: number; estimated_capacity?: number } | null, requestedWorkers = 2, manualOverride = false): { mode: 'tandem' | 'parallel'; workers: number } {
  const limit = simultaneousWorkerLimit(capacity);
  if (mode === 'parallel' && (limit >= 2 || manualOverride)) {
    const target = manualOverride ? requestedWorkers : limit;
    return { mode: 'parallel', workers: Math.max(2, Math.min(8, Math.floor(target || 2))) };
  }
  return { mode: 'tandem', workers: 1 };
}

export function selectActiveBatchJob(items: BatchItem[] | undefined, selectedJobId: string | null): BatchItem | undefined {
  if (!items?.length) return undefined;
  if (selectedJobId) {
    const pinned = items.find(item => item.id === selectedJobId);
    if (pinned) return pinned;
  }
  return items.find(item => item.status === 'RUNNING')
    ?? items.find(item => item.status === 'CONCEPT_READY')
    ?? items[0];
}

export function isBatchViewportLoading(group: BatchGroup | null, job: BatchItem | undefined, selectedJobId: string | null): boolean {
  if (!group) return true;
  if (job?.status === 'RUNNING') return true;
  if (!selectedJobId && group.status === 'RUNNING' && !group.items?.some(item => item.status === 'RUNNING' || item.status === 'SUCCEEDED' || item.status === 'CONCEPT_READY')) {
    return true;
  }
  return false;
}

export function batchWaitingMessage(group: BatchGroup | null, job: BatchItem | undefined): string | undefined {
  if (group?.status !== 'WAITING') return undefined;
  if (group.items?.some(item => item.status === 'RUNNING')) return undefined;
  if (job && job.status !== 'QUEUED') return undefined;
  const text = group.message?.trim();
  return text || undefined;
}
