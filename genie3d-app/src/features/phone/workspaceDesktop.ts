import type {
  Preview3DMetadata,
  WorkspaceAssetReply,
  WorkspaceCommand,
  WorkspaceDownload,
  WorkspaceMediaKind,
  WorkspaceMediaListReply,
  WorkspaceProjectsReply,
  WorkspaceReply,
  WorkspaceSnapshot,
  WorkspaceView,
} from './workspaceProtocol.ts';
import {
  PREVIEW_3D_DC_CHUNK_BYTES,
  PREVIEW_3D_MAX_BYTES,
  PREVIEW_3D_RELAY_CHUNK_BYTES,
  WORKSPACE_SNAPSHOT_MAX_BYTES,
  clampListPagination,
  isValidSha256Hex,
  validatePreview3DMetadata,
} from './workspaceProtocol.ts';
import type { UploadImageMetadata } from './remoteClient.ts';

export const WORKSPACE_RELAY_JSON_MAX_BYTES = 17408; // 17 KiB inner JSON cap (below 24,000-char DiscoveryRoom.send envelope ceiling)
const PREVIEW_3D_CACHE_MAX_ENTRIES = 16;
const PREVIEW_3D_CACHE_MAX_BYTES = 32 * 1024 * 1024;

export interface WorkspaceOwner {
  screen?: string;
  priority?: number;
  authority?: object;
  view: WorkspaceView;
  edit?: (field: string, value: unknown) => void | Promise<void>;
  act?: (id: string, value: unknown) => void | Promise<void>;
}

export interface WorkspaceListParams {
  offset: number;
  limit: number;
  query?: string;
}

export interface WorkspaceMediaListParams {
  offset: number;
  limit: number;
  kind?: 'all' | WorkspaceMediaKind;
  query?: string;
}

export interface WorkspaceCreateProjectParams {
  name?: string;
  mode?: string;
}

export type WorkspacePreview3DEntry = {
  meta: Preview3DMetadata;
  bytes: Uint8Array<ArrayBuffer>;
  ids: Set<string>;
  valid?: () => boolean;
};

const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value)).length;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 8192;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + step));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
}

function compactRelaySnapshot(workspace: WorkspaceSnapshot, limit: number): void {
  if (utf8ByteLength(workspace) <= limit) return;

  // 1. Trim version:* actions beyond the latest 4, then drop remaining version:* / slicer:* if still over
  const versionIndices: number[] = [];
  for (let i = 0; i < workspace.actions.length; i++) {
    if (workspace.actions[i].id.startsWith('version:')) versionIndices.push(i);
  }
  if (versionIndices.length > 4) {
    const keepSet = new Set(versionIndices.slice(-4));
    workspace.actions = workspace.actions.filter((action, idx) => !action.id.startsWith('version:') || keepSet.has(idx));
  }
  if (utf8ByteLength(workspace) <= limit) return;

  workspace.actions = workspace.actions.filter(action => !action.id.startsWith('version:') && !action.id.startsWith('slicer:'));
  if (utf8ByteLength(workspace) <= limit) return;

  // 2. Strip inline previewData from inputs
  for (const input of workspace.inputs) {
    if ('previewData' in input) delete input.previewData;
  }
  if (utf8ByteLength(workspace) <= limit) return;

  // 3. Trim unselected non-received inputs from oldest first
  while (utf8ByteLength(workspace) > limit) {
    const dropIdx = workspace.inputs.findIndex(input => !input.selected && input.role !== 'received');
    if (dropIdx >= 0) {
      workspace.inputs.splice(dropIdx, 1);
      continue;
    }
    const anyUnselectedIdx = workspace.inputs.findIndex(input => !input.selected);
    if (anyUnselectedIdx >= 0) {
      workspace.inputs.splice(anyUnselectedIdx, 1);
      continue;
    }
    break;
  }
  if (utf8ByteLength(workspace) <= limit) return;

  // 4. Trim excess input labels / notice / prompt if still slightly over
  if (workspace.notice.length > 160) {
    workspace.notice = workspace.notice.slice(0, 157) + '…';
  }
  if (utf8ByteLength(workspace) <= limit) return;
  if (workspace.prompt.length > 240) {
    workspace.prompt = workspace.prompt.slice(0, 237) + '…';
  }
  if (utf8ByteLength(workspace) <= limit) return;

  // 5. Last resort: drop remaining inputs from end while preserving at least one selected item if possible
  while (workspace.inputs.length > 1 && utf8ByteLength(workspace) > limit) {
    workspace.inputs.pop();
  }
}

function fitListReply<T extends { projects: any[]; hasMore: boolean } | { items: any[]; hasMore: boolean }>(
  reply: T,
  limitBytes: number,
): T {
  const clone = structuredClone(reply);
  const list = 'projects' in clone ? clone.projects : clone.items;
  while (list.length > 0 && utf8ByteLength(clone) > limitBytes) {
    if (list.length === 1) {
      const only = list[0];
      if (only && typeof only === 'object') {
        if ('previewData' in only && only.previewData) {
          delete only.previewData;
          if (utf8ByteLength(clone) <= limitBytes) break;
        }
        if ('thumbnailAsset' in only && only.thumbnailAsset) {
          delete only.thumbnailAsset;
          if (utf8ByteLength(clone) <= limitBytes) break;
        }
        if ('preview' in only && only.preview) {
          delete only.preview;
          if (utf8ByteLength(clone) <= limitBytes) break;
        }
      }
    }
    list.pop();
    clone.hasMore = true;
  }
  if (utf8ByteLength(clone) > limitBytes) {
    throw new Error('This workspace list exceeds the mobile message limit.');
  }
  return clone;
}

// One live desktop stage owner. No alternate copy of the generation pipeline.
export class CompanionWorkspace {
  private download?: { meta: WorkspaceDownload; blob: Blob; valid: () => boolean; expires: number };
  async prepareDownload(blob: Blob, name: string, valid: () => boolean) {
    if (!blob.size || blob.size > 32 * 1024 * 1024) throw new Error('Phone GLB downloads support up to 32 MiB. Save this larger result on desktop.');
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    if (!valid()) throw new Error('The desktop result changed. Review it before preparing another download.');
    const meta = { id: crypto.randomUUID(), name: name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 128), size: blob.size, sha256: Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('') };
    this.download = { meta, blob, valid, expires: Date.now() + 300000 }; this.revision++;
  }

  private activePreview3d?: Preview3DMetadata;
  private preview3dEntries = new Map<string, WorkspacePreview3DEntry>();
  private preview3dLoader?: (id: string, sha256: string) => Promise<{ meta: Preview3DMetadata; bytes: Uint8Array<ArrayBuffer>; valid?: () => boolean } | null>;
  setPreview3dLoader(handler: (id: string, sha256: string) => Promise<{ meta: Preview3DMetadata; bytes: Uint8Array<ArrayBuffer>; valid?: () => boolean } | null>) {
    this.preview3dLoader = handler;
    return () => { if (this.preview3dLoader === handler) this.preview3dLoader = undefined; };
  }
  private evictPreview3dCache(protectSha?: string) {
    const totalBytes = () => {
      let sum = 0;
      for (const item of this.preview3dEntries.values()) sum += item.bytes.byteLength;
      return sum;
    };
    for (const key of [...this.preview3dEntries.keys()]) {
      if (this.preview3dEntries.size <= PREVIEW_3D_CACHE_MAX_ENTRIES && totalBytes() <= PREVIEW_3D_CACHE_MAX_BYTES) break;
      if (key === protectSha || key === this.activePreview3d?.sha256) continue;
      this.preview3dEntries.delete(key);
    }
  }
  async setPreview3d(meta: Preview3DMetadata, bytes: Uint8Array<ArrayBuffer>, valid?: () => boolean): Promise<Preview3DMetadata> {
    if (!bytes.byteLength || bytes.byteLength > PREVIEW_3D_MAX_BYTES) {
      throw new Error('3D preview exceeds the 3.5 MiB mobile limit.');
    }
    if (bytes.byteLength !== meta.size || !validatePreview3DMetadata(meta)) {
      throw new Error('Invalid 3D preview metadata.');
    }
    const digest = await sha256Hex(bytes);
    if (digest !== meta.sha256) {
      throw new Error('3D preview SHA-256 mismatch.');
    }
    if (valid && !valid()) {
      throw new Error('The desktop result changed before the 3D preview finished.');
    }
    const existing = this.preview3dEntries.get(meta.sha256);
    const ids = existing ? existing.ids : new Set<string>();
    ids.add(meta.id);
    if (existing) this.preview3dEntries.delete(meta.sha256);
    const clonedMeta = structuredClone(meta);
    this.preview3dEntries.set(meta.sha256, { meta: clonedMeta, bytes, ids, valid });
    this.evictPreview3dCache(meta.sha256);
    if (JSON.stringify(this.activePreview3d) !== JSON.stringify(clonedMeta)) {
      this.activePreview3d = clonedMeta;
      this.revision++;
    }
    return clonedMeta;
  }
  updatePreview3dMetadata(meta: Preview3DMetadata): Preview3DMetadata {
    if (!validatePreview3DMetadata(meta)) {
      throw new Error('Invalid 3D preview metadata.');
    }
    const existing = this.preview3dEntries.get(meta.sha256);
    if (!existing) {
      throw new Error('3D preview bytes are not cached for this digest.');
    }
    const clonedMeta = structuredClone(meta);
    existing.meta = clonedMeta;
    existing.ids.add(meta.id);
    this.preview3dEntries.delete(meta.sha256);
    this.preview3dEntries.set(meta.sha256, existing);
    if (JSON.stringify(this.activePreview3d) !== JSON.stringify(clonedMeta)) {
      this.activePreview3d = clonedMeta;
      this.revision++;
    }
    return clonedMeta;
  }
  clearPreview3d() {
    if (this.activePreview3d !== undefined) {
      this.activePreview3d = undefined;
      this.revision++;
    }
  }

  private projectOpen?: (path: string) => Promise<void>;
  setProjectOpen(handler: (path: string) => Promise<void>) { this.projectOpen = handler; return () => { if (this.projectOpen === handler) this.projectOpen = undefined; }; }
  async openProject(path: string) { if (!this.projectOpen) throw new Error('Desktop project navigation is unavailable.'); await this.projectOpen(path); }

  private projectList?: (params: WorkspaceListParams) => Promise<WorkspaceProjectsReply> | WorkspaceProjectsReply;
  setProjectList(handler: (params: WorkspaceListParams) => Promise<WorkspaceProjectsReply> | WorkspaceProjectsReply) {
    this.projectList = handler;
    return () => { if (this.projectList === handler) this.projectList = undefined; };
  }

  private projectCreate?: (params: WorkspaceCreateProjectParams) => Promise<void>;
  setProjectCreate(handler: (params: WorkspaceCreateProjectParams) => Promise<void>) {
    this.projectCreate = handler;
    return () => { if (this.projectCreate === handler) this.projectCreate = undefined; };
  }

  private mediaList?: (params: WorkspaceMediaListParams) => Promise<WorkspaceMediaListReply> | WorkspaceMediaListReply;
  setMediaList(handler: (params: WorkspaceMediaListParams) => Promise<WorkspaceMediaListReply> | WorkspaceMediaListReply) {
    this.mediaList = handler;
    return () => { if (this.mediaList === handler) this.mediaList = undefined; };
  }

  private resultNavigation?: (id?: string) => Promise<void>;
  setResultNavigation(handler: (id?: string) => Promise<void>) { this.resultNavigation = handler; return () => { if (this.resultNavigation === handler) this.resultNavigation = undefined; }; }
  async navigateResult(id?: string) { if (!this.resultNavigation) throw new Error('Wait for the desktop viewer to finish loading.'); await this.resultNavigation(id); }
  private epoch = crypto.randomUUID();
  private revision = 0;
  private owner: WorkspaceOwner | null = null;
  private owners = new Map<symbol, WorkspaceOwner>();
  private defaultOwner = Symbol('default');
  private context: { job?: WorkspaceSnapshot['job']; notice?: string; view?: string } = {};
  setContext(value: { job?: WorkspaceSnapshot['job']; notice?: string; view?: string }) { if (JSON.stringify(value) !== JSON.stringify(this.context)) { this.context = value; this.revision++; this.reconcileOwner(); } }
  private authority?: object;
  private reviewedAuthority?: object;
  private signature = '';
  private reviewSignature = '';
  private busy = false;
  private unconfirmedSubmission = false;
  private unknownSubmission = false;
  beginSubmission() { if (this.busy) this.unconfirmedSubmission = true; }
  confirmSubmission() { this.unconfirmedSubmission = false; }
  clearSubmissionGuard() { this.unknownSubmission = false; this.unconfirmedSubmission = false; this.revision++; }
  private generationAction(id: string, view: WorkspaceView) { return id === 'generate' || id === 'reroll' || id === 'start' || (id === 'continue' && !view.inputs.length); }
  private reviewed = '';
  assertReviewed() { if (this.busy && this.reviewed !== this.reviewSignature || (this.busy && this.reviewedAuthority !== this.authority)) throw new Error('Desktop inputs or settings changed before submission. Refresh and review again.'); }
  private operations = new Map<string, { fingerprint: string; result: Promise<WorkspaceReply>; settled: boolean }>();
  private operationMessages = new Map<string, string>();
  // Long actions must not occupy the ordered DataChannel request queue: heartbeats,
  // authoritative reads and cancellation remain available while desktop work runs.
  async dispatch(device: string, command: WorkspaceCommand, options?: { direct?: boolean }): Promise<WorkspaceReply | WorkspaceAssetReply | WorkspaceProjectsReply | WorkspaceMediaListReply> {
    const direct = options?.direct !== false;
    const work = this.command(device, command, options);
    if (command.type !== 'workspace_action') return work;
    const entry = this.operations.get(`${device}:${command.operationId}`);
    if (!entry || entry.settled) return work;
    void work.catch(() => {}); // The recorded operation outcome is surfaced by the next workspace read.
    return { ...this.reply(device, direct), pending: true };
  }
  private assets = new Map<string, () => Promise<Blob>>();
  private previews = new Map<string, { source: Blob | string; read: () => Promise<Blob> }>();
  preview(id: string, source: Blob | string) {
    if (this.previews.get(id)?.source !== source) {
      let cached: Promise<Blob> | undefined;
      const read = () => cached ??= workspaceThumbnail(source).catch(error => { cached = undefined; throw error; });
      this.previews.set(id, { source, read });
      if (this.previews.size > 120) this.previews.delete(this.previews.keys().next().value!);
      this.asset(id, read);
    }
    return id;
  }
  private files = new WeakMap<Blob, string>();
  private received = new Map<string, { id: string; name: string; file: File; device: string; metadata?: UploadImageMetadata }>();
  private stageReceived?: (file: File) => Promise<void> | void;
  fileId(file: Blob): string { let id = this.files.get(file); if (!id) { id = crypto.randomUUID(); this.files.set(file, id); } return id; }
  asset(id: string, read: () => Promise<Blob>) { this.assets.set(id, read); if (this.assets.size > 160) this.assets.delete(this.assets.keys().next().value!); return id; }
  receive(device: string, transfer: string, file: File, metadata?: UploadImageMetadata) {
    this.revision++;
    this.received.set(`${device}:${transfer}`, { id: transfer, name: file.name, file, device, ...(metadata ? { metadata } : {}) });
    while (this.received.size > 40 || [...this.received.values()].reduce((size, photo) => size + photo.file.size, 0) > 64 * 1024 * 1024) {
      this.received.delete(this.received.keys().next().value!);
    }
  }
  getReceivedMetadata(device: string, transfer: string): UploadImageMetadata | undefined {
    return this.received.get(`${device}:${transfer}`)?.metadata;
  }
  setIntake(handler: (file: File) => Promise<void> | void) { this.stageReceived = handler; return () => { if (this.stageReceived === handler) this.stageReceived = undefined; }; }
  publish(owner: WorkspaceOwner, key = this.defaultOwner) { this.owners.set(key, owner); this.reconcileOwner(); }
  clear(key: symbol) { if (this.owners.delete(key)) this.reconcileOwner(); }
  private reconcileOwner() {
    let owner: WorkspaceOwner | null = null;
    for (const candidate of this.owners.values()) {
      if (candidate.screen && this.context.view && candidate.screen !== this.context.view) continue;
      if (!owner || (candidate.priority ?? 0) >= (owner.priority ?? 0)) owner = candidate;
    }
    const signature = owner ? JSON.stringify(owner.view) : '';
    if (signature !== this.signature || owner?.authority !== this.authority) { this.signature = signature; this.revision++; }
    this.reviewSignature = owner ? JSON.stringify({ project: owner.view.project, mode: owner.view.mode, stage: owner.view.stage, prompt: owner.view.prompt, inputs: owner.view.inputs.map(input => [input.id, input.selected, input.preview, input.order]), fields: owner.view.fields.map(field => [field.id, field.value]) }) : '';
    this.authority = owner?.authority; this.owner = owner;
  }
  snapshot(): WorkspaceSnapshot {
    const view = this.owner?.view ?? { project: '', mode: '', stage: 'Unavailable', prompt: '', inputs: [], fields: [], actions: [], notice: 'Open a supported workspace on the desktop.' };
    const actions = view.actions.map(action => this.unknownSubmission && this.generationAction(action.id, view) ? { ...action, enabled: false, reason: 'Submission status unknown. Check the desktop before starting another job.' } : action);
    const candidatePreview = view.preview3d ?? this.activePreview3d;
    const preview3d = candidatePreview && validatePreview3DMetadata(candidatePreview) ? candidatePreview : undefined;
    return structuredClone({
      ...view,
      actions,
      download: this.download && this.download.expires > Date.now() && this.download.valid() ? this.download.meta : undefined,
      job: view.job || this.context.job,
      ...(preview3d ? { preview3d } : {}),
      notice: [view.notice, this.context.notice].filter(Boolean).join(' '),
      protocol: 1,
      revision: `${this.epoch}:${this.revision}`,
      busy: this.busy,
    });
  }
  private resolveChunkLength(requested: unknown, direct: boolean): number {
    const maxChunk = direct ? PREVIEW_3D_DC_CHUNK_BYTES : PREVIEW_3D_RELAY_CHUNK_BYTES;
    if (requested === undefined) return maxChunk;
    if (typeof requested !== 'number' || !Number.isSafeInteger(requested) || requested < 1) {
      throw new Error('Invalid chunk length.');
    }
    return Math.min(maxChunk, requested);
  }
  async command(device: string, command: WorkspaceCommand, options?: { direct?: boolean }): Promise<WorkspaceReply | WorkspaceAssetReply | WorkspaceProjectsReply | WorkspaceMediaListReply> {
    const direct = options?.direct !== false;
    if (command.type === 'workspace_get') return this.reply(device, direct);
    if (command.type === 'workspace_download') {
      const file = this.download;
      if (!file || command.asset !== file.meta.id || file.expires <= Date.now() || !file.valid()) throw new Error('Download expired or desktop result changed. Prepare it again.');
      if (!Number.isSafeInteger(command.offset) || command.offset! < 0 || command.offset! >= file.blob.size) throw new Error('Invalid download offset.');
      const chunkLength = this.resolveChunkLength(command.length, direct);
      const bytes = new Uint8Array(await file.blob.slice(command.offset, command.offset! + chunkLength).arrayBuffer());
      return { asset: { bytes: bytesToBase64(bytes), offset: command.offset!, total: file.blob.size, mime: 'model/gltf-binary' } };
    }
    if (command.type === 'workspace_asset') {
      const asset = command.asset && this.assets.get(command.asset);
      if (!asset || !Number.isSafeInteger(command.offset) || command.offset! < 0) throw new Error('Preview is no longer available. Refresh the workspace.');
      const blob = await asset();
      if (blob.size > 256 * 1024) throw new Error('Preview exceeds the mobile size limit.');
      const offset = command.offset!;
      if (offset > blob.size) throw new Error('Invalid preview offset.');
      const chunkLength = Math.min(PREVIEW_3D_RELAY_CHUNK_BYTES, this.resolveChunkLength(command.length, direct));
      const bytes = new Uint8Array(await blob.slice(offset, offset + chunkLength).arrayBuffer());
      return { asset: { bytes: bytesToBase64(bytes), offset, total: blob.size, mime: blob.type } };
    }
    if (command.type === 'workspace_preview_3d') {
      if (typeof command.id !== 'string' || !command.id.length || command.id.length > 128) {
        throw new Error('Invalid 3D preview id.');
      }
      if (!isValidSha256Hex(command.sha256)) {
        throw new Error('Invalid 3D preview sha256.');
      }
      let entry = this.preview3dEntries.get(command.sha256);
      if (!entry && this.preview3dLoader) {
        const loaded = await this.preview3dLoader(command.id, command.sha256);
        if (loaded) {
          await this.setPreview3d(loaded.meta, loaded.bytes, loaded.valid);
          entry = this.preview3dEntries.get(command.sha256);
        }
      }
      if (!entry || (!entry.ids.has(command.id) && entry.meta.id !== command.id) || entry.valid?.() === false) {
        throw new Error('3D preview is no longer available. Refresh the workspace.');
      }
      // Refresh LRU position
      this.preview3dEntries.delete(command.sha256);
      this.preview3dEntries.set(command.sha256, entry);
      const offset = command.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= entry.bytes.byteLength) {
        throw new Error('Invalid 3D preview offset.');
      }
      const chunkLength = this.resolveChunkLength(command.length, direct);
      const slice = entry.bytes.subarray(offset, Math.min(entry.bytes.byteLength, offset + chunkLength));
      return {
        asset: {
          bytes: bytesToBase64(slice),
          offset,
          total: entry.bytes.byteLength,
          mime: entry.meta.format === 'octa_atlas_v1' ? 'application/x-genie-octa-atlas' : 'model/gltf-binary',
          sha256: entry.meta.sha256,
        },
      };
    }
    if (command.type === 'workspace_projects') {
      if (!this.projectList) throw new Error('Desktop project listing is unavailable.');
      const { offset, limit } = clampListPagination(command.offset, command.limit);
      const query = typeof command.query === 'string' ? command.query.trim().slice(0, 128) : undefined;
      const result = await this.projectList({ offset, limit, ...(query ? { query } : {}) });
      const normalized: WorkspaceProjectsReply = {
        projects: Array.isArray(result.projects) ? result.projects.slice(0, limit) : [],
        total: typeof result.total === 'number' && result.total >= 0 ? Math.floor(result.total) : 0,
        offset,
        limit,
        hasMore: Boolean(result.hasMore) || (Array.isArray(result.projects) && result.projects.length > limit),
      };
      const limitBytes = direct ? WORKSPACE_SNAPSHOT_MAX_BYTES : WORKSPACE_RELAY_JSON_MAX_BYTES;
      return fitListReply(normalized, limitBytes);
    }
    if (command.type === 'workspace_media_list') {
      if (!this.mediaList) throw new Error('Desktop media library listing is unavailable.');
      const { offset, limit } = clampListPagination(command.offset, command.limit);
      const kind = command.kind && ['all', 'image', 'mesh', 'concept'].includes(command.kind) ? command.kind : 'all';
      const query = typeof command.query === 'string' ? command.query.trim().slice(0, 128) : undefined;
      const result = await this.mediaList({ offset, limit, kind, ...(query ? { query } : {}) });
      const normalized: WorkspaceMediaListReply = {
        items: Array.isArray(result.items) ? result.items.slice(0, limit) : [],
        total: typeof result.total === 'number' && result.total >= 0 ? Math.floor(result.total) : 0,
        offset,
        limit,
        hasMore: Boolean(result.hasMore) || (Array.isArray(result.items) && result.items.length > limit),
      };
      const limitBytes = direct ? WORKSPACE_SNAPSHOT_MAX_BYTES : WORKSPACE_RELAY_JSON_MAX_BYTES;
      return fitListReply(normalized, limitBytes);
    }

    const operation = command.operationId;
    if (!operation || !/^[a-zA-Z0-9-]{16,80}$/.test(operation)) throw new Error('A unique workspace operation is required.');
    const { sentAt: _sentAt, ...opCommand } = command as WorkspaceCommand & { sentAt?: unknown };
    const key = `${device}:${operation}`, fingerprint = JSON.stringify(opCommand);
    const previous = this.operations.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('Operation ID was reused for different changes.');
      const cached = await previous.result;
      return direct ? cached : this.compactReplyForRelay(cached);
    }
    if (this.operations.size >= 512) this.operations.delete(this.operations.keys().next().value!); // Evicted retries still carry a consumed revision and cannot execute again.

    const isProjectSwitch = command.type === 'workspace_open_project' || command.type === 'workspace_new_project';
    const revisionMismatch = isProjectSwitch
      ? (command.revision !== undefined && command.revision !== this.snapshot().revision)
      : command.revision !== this.snapshot().revision;
    if (revisionMismatch || this.busy) {
      return { ...this.reply(device, direct), conflict: true, message: 'The desktop workspace changed. Review the refreshed state before continuing.' };
    }
    if (command.type === 'workspace_action') {
      const view = this.owner?.view;
      const selected = view?.inputs.filter(input => input.selected).map(input => input.id);
      if (JSON.stringify(selected) !== JSON.stringify(command.selectedIds)) return { ...this.reply(device, direct), conflict: true, message: 'Selected inputs changed. Review them again.' };
      const action = view?.actions.find(action => action.id === command.action);
      if (!action?.enabled || !this.owner?.act) throw new Error(action?.reason || 'This action is unavailable.');
      if (this.unknownSubmission && this.generationAction(action.id, view!)) throw new Error('Submission status unknown. Check desktop before starting another generation.');
    }
    // Reserve BEFORE invoking the owner or awaiting. Another phone cannot overwrite this edit/start.
    this.busy = true; this.reviewed = this.reviewSignature; this.reviewedAuthority = this.authority; this.revision++;
    const result = Promise.resolve().then(async () => {
      if (command.type === 'workspace_open_project') {
        if (typeof command.projectId !== 'string' || !command.projectId.trim()) {
          throw new Error('Choose a saved project to open.');
        }
        await this.openProject(command.projectId.trim());
        await new Promise(resolve => setTimeout(resolve, 0));
        return this.reply(device, direct);
      }
      if (command.type === 'workspace_new_project') {
        if (!this.projectCreate) throw new Error('Desktop project creation is unavailable.');
        const name = typeof command.name === 'string' ? command.name.trim().slice(0, 128) : undefined;
        const mode = typeof command.mode === 'string' ? command.mode.trim().slice(0, 64) : undefined;
        await this.projectCreate({ ...(name ? { name } : {}), ...(mode ? { mode } : {}) });
        await new Promise(resolve => setTimeout(resolve, 0));
        return this.reply(device, direct);
      }

      this.assertReviewed();
      const owner = this.owner;
      if (!owner) throw new Error('The desktop workspace is not available.');
      if (command.type === 'workspace_edit') {
        if (command.field === 'stage_received') {
          const photo = this.received.get(`${device}:${String(command.value)}`);
          if (!photo || !this.stageReceived || owner.view.stage !== 'Input') throw new Error('Return the desktop to its input workspace before staging this photo.');
          await this.stageReceived(photo.file);
        } else {
          const field = owner.view.fields.find(field => field.id === command.field);
          if (command.field !== 'prompt' && !field) throw new Error('This setting is not editable in this stage.');
          if (field) {
            if (typeof command.value === 'string' && command.value.length > 4000) throw new Error('Use text up to 4,000 characters.');
            if (field.readOnly) throw new Error('This setting is read only.');
            if (typeof command.value !== typeof field.value || (typeof command.value === 'number' && (!Number.isFinite(command.value) || command.value < (field.min ?? -Infinity) || command.value > (field.max ?? Infinity)))) throw new Error('Setting is outside the desktop limits.');
            if (typeof command.value === 'number' && field.step && Math.abs((command.value - (field.min ?? 0)) / field.step - Math.round((command.value - (field.min ?? 0)) / field.step)) > 0.00001) throw new Error('Choose a supported setting increment.');
            if (field.options && !field.options.some(option => option.id === command.value)) throw new Error('Choose an available desktop option.');
          }
          if (command.field === 'prompt' && (typeof command.value !== 'string' || command.value.length > 4000)) throw new Error('Use a prompt up to 4,000 characters.');
          if (!owner.edit) throw new Error('This workspace is read only.');
          await owner.edit(command.field!, command.value);
        }
      } else if (command.type === 'workspace_action') {
        const selected = owner.view.inputs.filter(input => input.selected).map(input => input.id);
        if (JSON.stringify(selected) !== JSON.stringify(command.selectedIds)) return { ...this.reply(device, direct), conflict: true, message: 'Selected inputs changed. Review them again.' };
        const action = owner.view.actions.find(action => action.id === command.action);
        if (action && this.unknownSubmission && this.generationAction(action.id, owner.view)) throw new Error('Submission status unknown. Check desktop and open a new workspace before another generation.');
        if (!action?.enabled || !owner.act) throw new Error(action?.reason || 'This action is unavailable.');
        await owner.act(action.id, command.value);
      } else throw new Error('Unsupported workspace operation.');
      await new Promise(resolve => setTimeout(resolve, 0));
      return this.reply(device, direct);
    }).finally(() => { if (this.unconfirmedSubmission) { this.unknownSubmission = true; this.unconfirmedSubmission = false; this.revision++; } this.busy = false; this.reviewed = ''; this.revision++; }).then(reply => ({ ...reply, workspace: { ...this.reply(device, direct).workspace, busy: false } }));
    const entry = { fingerprint, result, settled: false };
    this.operations.set(key, entry);
    void result.then(() => { entry.settled = true; this.operationMessages.delete(device); }, error => { entry.settled = true; this.operationMessages.set(device, error instanceof Error ? error.message : 'Desktop operation failed.'); this.revision++; });
    return result;
  }
  private compactReplyForRelay(reply: WorkspaceReply): WorkspaceReply {
    const workspace = structuredClone(reply.workspace);
    const overhead = Math.max(0, utf8ByteLength({ ...reply, workspace: null }) - 4);
    const workspaceLimit = Math.max(0, WORKSPACE_RELAY_JSON_MAX_BYTES - overhead);
    if (utf8ByteLength(workspace) > workspaceLimit) {
      compactRelaySnapshot(workspace, workspaceLimit);
    }
    const relayReply: WorkspaceReply = { ...reply, workspace };
    if (utf8ByteLength(workspace) > WORKSPACE_RELAY_JSON_MAX_BYTES || utf8ByteLength(relayReply) > WORKSPACE_RELAY_JSON_MAX_BYTES) {
      throw new Error('This workspace exceeds the mobile message limit. Review fewer items on desktop.');
    }
    return relayReply;
  }
  private reply(device: string, direct = true): WorkspaceReply {
    const workspace = this.snapshot();
    const outcome = this.operationMessages.get(device);
    if (outcome) workspace.notice = [workspace.notice, outcome].filter(Boolean).join(' ');
    const photos = [...this.received.values()].filter(photo => photo.device === device);
    for (const photo of photos) if (workspace.stage === 'Input' && !workspace.inputs.some(input => input.id === this.fileId(photo.file))) workspace.inputs.push({ id: photo.id, name: photo.name, selected: false, role: 'received', order: workspace.inputs.length, preview: this.preview(photo.id, photo.file) });
    const limit = direct ? WORKSPACE_SNAPSHOT_MAX_BYTES : WORKSPACE_RELAY_JSON_MAX_BYTES;
    if (!direct) {
      const relayWorkspaceLimit = Math.max(0, limit - 32);
      if (utf8ByteLength(workspace) > relayWorkspaceLimit) {
        compactRelaySnapshot(workspace, relayWorkspaceLimit);
      }
      const relayReply: WorkspaceReply = { workspace };
      if (utf8ByteLength(relayReply) > limit) {
        throw new Error('This workspace exceeds the mobile message limit. Review fewer items on desktop.');
      }
      return relayReply;
    }
    if (utf8ByteLength(workspace) > limit) throw new Error('This workspace exceeds the mobile message limit. Review fewer items on desktop.');
    return { workspace };
  }
}
export const companionWorkspace = new CompanionWorkspace();

// Only thumbnails cross the workspace channel, never arbitrary filesystem URLs.
export async function workspaceThumbnail(source: Blob | string): Promise<Blob> {
  const blob = typeof source === 'string' ? await fetch(source).then(response => { if (!response.ok) throw new Error('Preview unavailable.'); return response.blob(); }) : source;
  const image = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, 480 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas'); canvas.width = Math.max(1, Math.round(image.width * scale)); canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d'); if (!context) throw new Error('Preview unavailable.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('Preview unavailable.')), 'image/webp', 0.75));
  } finally { image.close(); }
}

export function workspaceHistory<T extends { id: string }>(items: T[], selected: string | null, limit = 40): T[] {
  const visible = new Set(items.slice(-(limit - 1)).map(item => item.id));
  if (selected) visible.add(selected);
  return items.filter(item => visible.has(item.id));
}
