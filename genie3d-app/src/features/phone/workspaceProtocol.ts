export const WORKSPACE_SNAPSHOT_MAX_BYTES = 32768;
export const PREVIEW_3D_MAX_BYTES = 3670016;
export const PREVIEW_3D_DC_CHUNK_BYTES = 24576;
export const PREVIEW_3D_RELAY_CHUNK_BYTES = 12288;
export const WORKSPACE_LIST_DEFAULT_LIMIT = 20;
export const WORKSPACE_LIST_MAX_LIMIT = 40;

export type PreviewLightingPreset = 'studio' | 'soft' | 'dramatic';
export type PreviewMaterialPreset = 'original' | 'clay' | 'matte' | 'gloss';
export type Preview3DFormat = 'octa_atlas_v1' | 'glb';

export interface Preview3DFallbackRef {
  sha256: string;
  size: number;
  triangles: number;
}

export interface RemoteTelemetryHost {
  headless: boolean;
  cpuPct: number;
  ramUsedMb: number;
  ramTotalMb: number;
  gpuPct?: number | null;
  vramUsedMb?: number | null;
  vramTotalMb?: number | null;
  gpuName?: string | null;
}

export interface RemoteTelemetryJob {
  id: string;
  state: string;
  stage: string;
  progress: number;
  step?: number;
  totalSteps?: number;
  etaSec?: number;
  error?: string;
}

export interface RemoteTelemetryPreviewReady {
  id: string;
  sha256: string;
  format: Preview3DFormat;
  size: number;
  revision: number;
  gridSize?: number;
  hasNormals?: boolean;
}

export interface RemoteTelemetrySnapshot {
  ts: number;
  workspaceRev: string;
  sessionMode: 'headless' | 'mirror_desktop';
  host: RemoteTelemetryHost;
  job?: RemoteTelemetryJob;
  queue: { pending: number; running: number };
  previewReady?: RemoteTelemetryPreviewReady;
}

export interface PreviewEditState {
  pitchDeg: number;
  yawDeg: number;
  rollDeg: number;
  autoLeveled: boolean;
  textures: boolean;
  wireframe: boolean;
  spin: boolean;
  lighting: PreviewLightingPreset;
  materialPreset: PreviewMaterialPreset;
  tintHex?: string | null;
}

export interface Preview3DMetadata {
  id: string;
  revision: number;
  sha256: string;
  size: number;
  triangles: number;
  format: Preview3DFormat;
  gridSize?: number;
  cellPx?: number;
  hasNormals?: boolean;
  fallbackGlb?: Preview3DFallbackRef;
  maxEdgePx?: number;
  editState: PreviewEditState;
}

export type PreviewEditOp =
  | 'rotate_x'
  | 'rotate_y'
  | 'rotate_z'
  | 'auto_level'
  | 'reset_orientation'
  | 'toggle_textures'
  | 'toggle_wireframe'
  | 'toggle_spin'
  | 'set_lighting'
  | 'set_material';

export type PreviewEditPayload =
  | { op: 'rotate_x' | 'rotate_y' | 'rotate_z'; degrees: number }
  | { op: 'auto_level' | 'reset_orientation' }
  | { op: 'toggle_textures' | 'toggle_wireframe' | 'toggle_spin'; enabled?: boolean }
  | { op: 'set_lighting'; lighting: PreviewLightingPreset }
  | { op: 'set_material'; materialPreset: PreviewMaterialPreset; tintHex?: string | null };

export interface WorkspacePreview3DRequest {
  type: 'workspace_preview_3d';
  id: string;
  sha256: string;
  format?: Preview3DFormat;
  offset?: number;
  length?: number;
}

export interface WorkspacePreview3DReply {
  asset: {
    bytes: string;
    offset: number;
    total: number;
    mime: 'application/x-genie-octa-atlas' | 'model/gltf-binary';
    sha256?: string;
  };
}

export interface WorkspaceProjectSummary {
  id: string;
  name: string;
  updatedAt: string;
  photoCount: number;
  stage?: string;
  mode?: string;
  hasPreview3d?: boolean;
  isActive?: boolean;
  thumbnailAsset?: string;
}

export interface WorkspaceProjectsReply {
  projects: WorkspaceProjectSummary[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export type WorkspaceMediaKind = 'image' | 'mesh' | 'concept';

export interface WorkspaceMediaItem {
  id: string;
  name: string;
  kind: WorkspaceMediaKind;
  createdAt: string;
  size?: number;
  preview?: string;
  previewData?: string;
  selected?: boolean;
}

export interface WorkspaceMediaListReply {
  items: WorkspaceMediaItem[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export type WorkspaceCommandType =
  | 'workspace_get'
  | 'workspace_edit'
  | 'workspace_action'
  | 'workspace_asset'
  | 'workspace_download'
  | 'workspace_preview_3d'
  | 'workspace_projects'
  | 'workspace_open_project'
  | 'workspace_new_project'
  | 'workspace_media_list';

export interface WorkspaceInput { id: string; name: string; selected: boolean; role: 'staged' | 'proposal' | 'result' | 'received'; preview?: string; previewData?: string; order: number }
export interface WorkspaceField { id: string; label: string; value: string | number | boolean; options?: { id: string; label: string }[]; min?: number; max?: number; step?: number; readOnly?: boolean }
export interface WorkspaceAction { id: string; label: string; enabled: boolean; reason?: string }
export interface WorkspaceDownload { id: string; name: string; size: number; sha256: string }
export interface RemoteWork {
  id: string;
  name: string;
  due: number;
  state: 'waiting' | 'running' | 'completed' | 'cancelled' | 'interrupted' | 'failed';
}
export interface WorkspaceSnapshot {
  hostBusy?: boolean;
  currentWorkId?: string;
  remoteWork?: RemoteWork[];
  protocol: 1; revision: string; project: string; mode: string; stage: string; prompt: string;
  inputs: WorkspaceInput[]; fields: WorkspaceField[]; actions: WorkspaceAction[];
  notice: string; busy: boolean; download?: WorkspaceDownload; job?: { id: string; state: string; progress?: number; stage?: string; error?: string };
  preview3d?: Preview3DMetadata;
  sessionMode?: 'headless' | 'mirror_desktop';
  telemetry?: RemoteTelemetrySnapshot;
}
export type WorkspaceView = Omit<WorkspaceSnapshot, 'protocol' | 'revision' | 'busy'>;
export interface WorkspaceCommand {
  type: WorkspaceCommandType | (string & {});
  revision?: string;
  operationId?: string;
  selectedIds?: string[];
  field?: string;
  value?: unknown;
  action?: string;
  asset?: string;
  offset?: number;
  id?: string;
  sha256?: string;
  format?: Preview3DFormat;
  length?: number;
  limit?: number;
  query?: string;
  kind?: 'all' | WorkspaceMediaKind;
  projectId?: string;
  name?: string;
  mode?: string;
}
export interface WorkspaceReply {
  workspace: WorkspaceSnapshot;
  pending?: boolean;
  conflict?: boolean;
  message?: string;
  asset?: { bytes: string; offset: number; total: number; mime: string; sha256?: string };
}

export interface WorkspaceAssetReply { asset: { bytes: string; offset: number; total: number; mime: string; sha256?: string } }

export const DEFAULT_PREVIEW_EDIT_STATE: PreviewEditState = {
  pitchDeg: 0,
  yawDeg: 0,
  rollDeg: 0,
  autoLeveled: false,
  textures: true,
  wireframe: false,
  spin: false,
  lighting: 'studio',
  materialPreset: 'original',
  tintHex: null,
};

const LIGHTING_PRESETS: readonly PreviewLightingPreset[] = ['studio', 'soft', 'dramatic'];
const MATERIAL_PRESETS: readonly PreviewMaterialPreset[] = ['original', 'clay', 'matte', 'gloss'];

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function clampAngleDeg(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(-360, Math.min(360, value));
}

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
}

export function sanitizePreviewEditState(value: unknown): PreviewEditState {
  if (!value || typeof value !== 'object') return { ...DEFAULT_PREVIEW_EDIT_STATE };
  const raw = value as Record<string, unknown>;
  const lighting = LIGHTING_PRESETS.includes(raw.lighting as PreviewLightingPreset)
    ? (raw.lighting as PreviewLightingPreset)
    : DEFAULT_PREVIEW_EDIT_STATE.lighting;
  const materialPreset = MATERIAL_PRESETS.includes(raw.materialPreset as PreviewMaterialPreset)
    ? (raw.materialPreset as PreviewMaterialPreset)
    : DEFAULT_PREVIEW_EDIT_STATE.materialPreset;
  return {
    pitchDeg: clampAngleDeg(raw.pitchDeg),
    yawDeg: clampAngleDeg(raw.yawDeg),
    rollDeg: clampAngleDeg(raw.rollDeg),
    autoLeveled: typeof raw.autoLeveled === 'boolean' ? raw.autoLeveled : DEFAULT_PREVIEW_EDIT_STATE.autoLeveled,
    textures: typeof raw.textures === 'boolean' ? raw.textures : DEFAULT_PREVIEW_EDIT_STATE.textures,
    wireframe: typeof raw.wireframe === 'boolean' ? raw.wireframe : DEFAULT_PREVIEW_EDIT_STATE.wireframe,
    spin: typeof raw.spin === 'boolean' ? raw.spin : DEFAULT_PREVIEW_EDIT_STATE.spin,
    lighting,
    materialPreset,
    tintHex: isHexColor(raw.tintHex) ? raw.tintHex : null,
  };
}

export function validatePreview3DMetadata(value: unknown): value is Preview3DMetadata {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 128) return false;
  if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0) return false;
  if (!isValidSha256Hex(raw.sha256)) return false;
  if (typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size <= 0 || raw.size > PREVIEW_3D_MAX_BYTES) return false;
  if (typeof raw.triangles !== 'number' || !Number.isSafeInteger(raw.triangles) || raw.triangles < 0) return false;
  if (raw.format !== 'glb' && raw.format !== 'octa_atlas_v1') return false;
  if (raw.gridSize !== undefined && (typeof raw.gridSize !== 'number' || !Number.isSafeInteger(raw.gridSize) || raw.gridSize < 4 || raw.gridSize > 32)) return false;
  if (raw.cellPx !== undefined && (typeof raw.cellPx !== 'number' || !Number.isSafeInteger(raw.cellPx) || raw.cellPx < 32 || raw.cellPx > 1024)) return false;
  if (raw.hasNormals !== undefined && typeof raw.hasNormals !== 'boolean') return false;
  if (raw.maxEdgePx !== undefined && (typeof raw.maxEdgePx !== 'number' || !Number.isSafeInteger(raw.maxEdgePx) || raw.maxEdgePx <= 0)) return false;
  if (!raw.editState || typeof raw.editState !== 'object') return false;
  const es = raw.editState as Record<string, unknown>;
  if (typeof es.pitchDeg !== 'number' || !Number.isFinite(es.pitchDeg) || es.pitchDeg < -360 || es.pitchDeg > 360) return false;
  if (typeof es.yawDeg !== 'number' || !Number.isFinite(es.yawDeg) || es.yawDeg < -360 || es.yawDeg > 360) return false;
  if (typeof es.rollDeg !== 'number' || !Number.isFinite(es.rollDeg) || es.rollDeg < -360 || es.rollDeg > 360) return false;
  if (typeof es.autoLeveled !== 'boolean' || typeof es.textures !== 'boolean' || typeof es.wireframe !== 'boolean' || typeof es.spin !== 'boolean') return false;
  if (!LIGHTING_PRESETS.includes(es.lighting as PreviewLightingPreset)) return false;
  if (!MATERIAL_PRESETS.includes(es.materialPreset as PreviewMaterialPreset)) return false;
  if (es.tintHex !== undefined && es.tintHex !== null && !isHexColor(es.tintHex)) return false;
  return true;
}

export function parsePreviewEditPayload(value: unknown): PreviewEditPayload {
  let rawObj: unknown = value;
  if (typeof value === 'string') {
    if (!value.length || value.length > 1024) throw new Error('Preview edit payload exceeds size limit.');
    try {
      rawObj = JSON.parse(value);
    } catch {
      throw new Error('Invalid preview edit JSON.');
    }
  }
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new Error('Invalid preview edit payload.');
  }
  const obj = rawObj as Record<string, unknown>;
  const op = obj.op;
  if (op === 'rotate_x' || op === 'rotate_y' || op === 'rotate_z') {
    if (typeof obj.degrees !== 'number' || !Number.isFinite(obj.degrees) || obj.degrees < -360 || obj.degrees > 360) {
      throw new Error('Invalid rotation degrees for preview edit.');
    }
    return { op, degrees: obj.degrees };
  }
  if (op === 'auto_level' || op === 'reset_orientation') {
    return { op };
  }
  if (op === 'toggle_textures' || op === 'toggle_wireframe' || op === 'toggle_spin') {
    if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') {
      throw new Error('Invalid boolean flag for preview toggle.');
    }
    return obj.enabled !== undefined ? { op, enabled: obj.enabled } : { op };
  }
  if (op === 'set_lighting') {
    if (!LIGHTING_PRESETS.includes(obj.lighting as PreviewLightingPreset)) {
      throw new Error('Invalid lighting preset.');
    }
    return { op, lighting: obj.lighting as PreviewLightingPreset };
  }
  if (op === 'set_material') {
    if (!MATERIAL_PRESETS.includes(obj.materialPreset as PreviewMaterialPreset)) {
      throw new Error('Invalid material preset.');
    }
    if (obj.tintHex !== undefined && obj.tintHex !== null && !isHexColor(obj.tintHex)) {
      throw new Error('Invalid material tint hex color.');
    }
    return obj.tintHex !== undefined
      ? { op, materialPreset: obj.materialPreset as PreviewMaterialPreset, tintHex: obj.tintHex as string | null }
      : { op, materialPreset: obj.materialPreset as PreviewMaterialPreset };
  }
  throw new Error('Unsupported preview edit operation.');
}

export function clampListPagination(offset?: number, limit?: number): { offset: number; limit: number } {
  const safeOffset = typeof offset === 'number' && Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
  const rawLimit = typeof limit === 'number' && Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : WORKSPACE_LIST_DEFAULT_LIMIT;
  const safeLimit = Math.min(WORKSPACE_LIST_MAX_LIMIT, Math.max(1, rawLimit));
  return { offset: safeOffset, limit: safeLimit };
}
