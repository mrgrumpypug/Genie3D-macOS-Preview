import { invoke, isTauri } from '@tauri-apps/api/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExpandedLibraryDialog } from '../../components/Shell/LibraryBrowserControls';
import { GeometrySettingsControls } from '../../components/GeometrySettingsControls';
import { ReferenceGenerationVisualizer } from '../../components/ReferenceGenerationVisualizer';
import { ThumbnailProgressPill } from '../../components/ThumbnailProgressPill';
import { useProjectLibraryStore } from '../../store/useProjectLibraryStore';
import { BATCH_API, batchRequest, childProjectPath, parseBatchPrompts, uploadBatchImages } from './batchApi';
import type { BatchCapacity, BatchGroup, BatchItem, BatchSettings } from './batchApi';
import { batchItemHasPreview, batchItemStatusLabel } from './batchReviewModel';
import './batch.css';
import { SurfaceFinishToggle } from '../surfaces/SurfaceFinishToggle';
import { useDevStore } from '../../store/useDevStore';
import { DEFAULT_SURFACE_OPTIONS } from '../surfaces/types';
import { useProjectNavigationGuard } from '../../store/useProjectExplorer';

const PAGE_SIZE = 48;
const INITIAL_SETTINGS: BatchSettings = { steps: 40, guidance: 6, octree_res: 256, cadfit: false, generate_texture: false, concept_model: 'flux2-klein-4b' };
const activeStatus = (status?: string) => ['RUNNING', 'WAITING', 'PAUSING', 'CANCELLING'].includes(status || '');

interface PickedFolderFile {
  name: string;
  path: string;
  mimeType: string;
  bytesBase64: string;
}

interface PickedFolderResult {
  folderPath: string;
  files: PickedFolderFile[];
}

function decodeBase64ToFile(entry: PickedFolderFile): File {
  const binary = atob(entry.bytesBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new File([bytes], entry.name, { type: entry.mimeType });
}

function ItemCard({ group, item, itemNumber, onOpen }: { group: BatchGroup; item: BatchItem; itemNumber: number; onOpen: (path: string) => void }) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const running = item.status === 'RUNNING';
  const hasPreview = batchItemHasPreview(item);
  const statusText = running || item.status === 'SUCCEEDED' ? undefined : batchItemStatusLabel(item.status);
  const preview = `${BATCH_API}/${group.id}/items/${item.id}/preview?attempt=${item.attempt}&status=${item.status}&stage=${encodeURIComponent(item.stage || '')}`;
  useEffect(() => setPreviewFailed(false), [preview]);
  return <article className="batch-card">
    <span className={`artifact-index${item.status === 'FAILED' ? ' is-error' : ''}`} aria-hidden="true">{itemNumber}</span>
    <div className="batch-preview" title={item.name}>
      {running && (!hasPreview || previewFailed) && <ReferenceGenerationVisualizer compact />}
      {hasPreview && !previewFailed && <img src={preview} alt={item.name} loading="lazy" decoding="async" onError={() => setPreviewFailed(true)} />}
      {running && <ThumbnailProgressPill progress={item.progress * 100} label={`${item.name} progress`} />}
      {statusText && <span className={`artifact-status-center${hasPreview && !previewFailed ? ' has-backdrop' : ''}${item.status === 'FAILED' ? ' is-error' : ''}`}>{statusText}</span>}
      {!running && !statusText && (!hasPreview || previewFailed) && <span aria-hidden="true">◇</span>}
    </div>
    <strong title={item.name}>{item.name}</strong>
    {item.error && <p className="batch-item-error">{item.error}</p>}
    {item.status === 'SUCCEEDED' && item.result?.project && <div className="batch-card-actions"><button onClick={() => onOpen(childProjectPath(group, item))}>Open project</button>
      {item.result.glb && <a href={`${BATCH_API}/${group.id}/items/${item.id}/glb`} download>GLB ↓</a>}</div>}
  </article>;
}

export function BatchWorkspace({ initialGroupId, onClose, onGroupChange, onNotify, initialFiles }: {
  initialGroupId: string | null; onClose: () => void; onGroupChange: (id: string | null) => void;
  onNotify: (message: string, warning?: boolean) => void;
  initialFiles?: File[];
}) {
  const experimentalTools = useDevStore(state => state.experimentalTools);
  const [groupId, setGroupId] = useState(initialGroupId);
  const [groups, setGroups] = useState<BatchGroup[]>([]);
  const [group, setGroup] = useState<BatchGroup | null>(null);
  const [page, setPage] = useState(0);
  const [revision, setRevision] = useState(0);
  const [name, setName] = useState('Batch project');
  const [kind, setKind] = useState<'images' | 'prompts'>('images');
  const [files, setFiles] = useState<File[]>(() => initialFiles || []);
  useEffect(() => {
    if (initialFiles && initialFiles.length > 0) {
      setFiles(initialFiles);
      setKind('images');
      setGroupId(null);
    }
  }, [initialFiles]);
  const [promptText, setPromptText] = useState('');
  const [variations, setVariations] = useState(1);
  const [settings, setSettings] = useState(INITIAL_SETTINGS);
  const [mode, setMode] = useState<'tandem' | 'parallel'>('tandem');
  const [workers, setWorkers] = useState(2);
  const [override, setOverride] = useState(false);
  const [capacity, setCapacity] = useState<BatchCapacity | null>(null);
  const [busy, setBusy] = useState(false);
  useProjectNavigationGuard(async () => {
    if (busy) throw new Error('Wait for the batch operation to finish.');
  }, busy ? 'Wait for the batch operation to finish.' : '');
  const [importProgress, setImportProgress] = useState('');
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(document.activeElement as HTMLElement);
  const importController = useRef<AbortController | null>(null);
  const lastNotice = useRef('');
  const refreshProjects = useProjectLibraryStore(state => state.refresh);
  const promptInfo = useMemo(() => {
    try { return { definitions: parseBatchPrompts(promptText, variations), error: '' }; }
    catch (error) { return { definitions: [], error: String(error instanceof Error ? error.message : error) }; }
  }, [promptText, variations]);
  const totalPrompts = promptInfo.definitions.reduce((total, p) => total + p.count, 0);

  const selectGroup = useCallback((id: string | null) => {
    setGroupId(id); setGroup(null); setPage(0); setError(''); onGroupChange(id);
  }, [onGroupChange]);

  useEffect(() => {
    const controller = new AbortController();
    void batchRequest<{ groups: BatchGroup[] }>('', { signal: controller.signal }).then(data => setGroups(data.groups)).catch(error => { if (!controller.signal.aborted) setError(String(error.message)); });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => () => importController.current?.abort(), []);

  useEffect(() => {
    if (!groupId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const data = await batchRequest<BatchGroup>(`/${groupId}?offset=${page * PAGE_SIZE}&limit=${PAGE_SIZE}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setGroup(data);
        if (data.message && data.message !== lastNotice.current && data.status !== 'DRAFT') {
          lastNotice.current = data.message; onNotify(data.message, data.status === 'WAITING');
        }
      } catch (error) { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error)); }
      finally { if (!controller.signal.aborted) timer = setTimeout(poll, 1800); }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [groupId, page, revision, onNotify]);

  useEffect(() => {
    if (groupId) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ input_kind: kind, octree_res: String(settings.octree_res), steps: String(settings.steps), guidance: String(settings.guidance), cadfit: String(settings.cadfit), generate_texture: String(settings.generate_texture), concept_model: settings.concept_model });
    void batchRequest<BatchCapacity>(`/capacity?${query}`, { signal: controller.signal }).then(setCapacity).catch(() => { if (!controller.signal.aborted) setCapacity(null); });
    return () => controller.abort();
  }, [groupId, kind, settings.octree_res, settings.steps, settings.guidance, settings.cadfit, settings.generate_texture, settings.concept_model]);

  const create = async () => {
    const controller = new AbortController(); importController.current = controller;
    setBusy(true); setError('');
    try {
      const created = await batchRequest<BatchGroup>('', { method: 'POST', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, input_kind: kind, settings, mode, workers, manual_override: override, prompts: kind === 'prompts' ? promptInfo.definitions : [] }) });
      selectGroup(created.id);
      if (kind === 'images') {
        const report = await uploadBatchImages(created.id, files, done => setImportProgress(`Copying images ${done.toLocaleString()} / ${files.length.toLocaleString()}`), controller.signal);
        if (report.rejected.length) onNotify(`${report.rejected.length} images were rejected. ${report.rejected.slice(0, 3).join(' • ')}`, true);
        if (!report.accepted) throw new Error('No images were accepted. The draft group has been kept.');
      }
      await batchRequest(`/${created.id}/start`, { method: 'POST', signal: controller.signal });
      setFiles([]); setRevision(value => value + 1); void refreshProjects();
    } catch (error) { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error)); }
    finally { if (!controller.signal.aborted) { setBusy(false); setImportProgress(''); } }
  };

  const action = async (command: string) => {
    if (!groupId) return;
    setBusy(true); setError('');
    try {
      await batchRequest(`/${groupId}/${command}`, command === 'generate-3d'
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
        : { method: 'POST' });
      setRevision(value => value + 1);
    }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };

  const openChild = (path: string) => { onClose(); window.dispatchEvent(new CustomEvent('genie:open-saved-project', { detail: path })); };
  const pickNativeFolder = async () => {
    try {
      const picked = await invoke<PickedFolderResult | null>('pick_folder_images');
      if (!picked) return;
      if (!picked.files.length) {
        onNotify('No PNG, JPEG, or WebP images were found in that folder.', true);
        return;
      }
      setFiles(picked.files.map(decodeBase64ToFile));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const ready = kind === 'images' ? files.length > 0 : totalPrompts > 0 && !promptInfo.error;
  const dismiss = useCallback(() => { if (!busy) onClose(); }, [busy, onClose]);

  return <ExpandedLibraryDialog label="Batch processing" allowStageNavigation dialogRef={dialogRef} returnFocusRef={returnFocusRef} onClose={dismiss}>
    <div className="batch-layout">
      <nav className="batch-groups" aria-label="Group projects"><button disabled={busy} onClick={() => selectGroup(null)}>+ New group project</button>
        <span className="batch-eyebrow">GROUP PROJECTS</span>{groups.map(entry => <button key={entry.id} disabled={busy} aria-current={groupId === entry.id ? 'page' : undefined} onClick={() => selectGroup(entry.id)} title={entry.name}>{entry.name}<small>{entry.total.toLocaleString()} models · {entry.status.toLowerCase()}</small></button>)}
      </nav>
      <main className="batch-main">
        {error && <p role="alert" className="batch-error">{error}</p>}
        {importProgress && <p role="status">{importProgress}</p>}
        {!groupId ? <>
          <div className="batch-heading"><span className="batch-eyebrow">ONE ITEM → ONE MODEL</span><h3>Create a group project</h3><p>Turn an image dataset or prompt collection into individual, editable 3D projects.</p></div>
          <div className="batch-setup"><section className="batch-inputs">
            <label>Group name<input value={name} maxLength={120} onChange={event => setName(event.target.value)} /></label>
            <div className="batch-segments" role="group" aria-label="Batch input type">{(['images', 'prompts'] as const).map(value => <button key={value} aria-pressed={kind === value} onClick={() => setKind(value)}>{value === 'images' ? 'Images' : 'Prompts'}</button>)}</div>
            {kind === 'images' ? <div className="batch-import"><strong>One picture, one model</strong><p>Choose thousands of images. Inputs are copied one at a time; originals are kept inside the group.</p><div className="batch-row">
              <label className="batch-file-button">
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="15" height="15" rx="2"/><circle cx="7.5" cy="8.5" r="1.2"/><path d="m18 15-3.5-3.5L7 19"/><path d="M19 3v5M16.5 5.5h5"/></svg>
                <span>Choose images</span>
                <input type="file" accept=".png,.jpg,.jpeg,.webp" multiple onChange={event => { setFiles(Array.from(event.target.files || [])); event.target.value = ''; }} />
              </label>
              {isTauri() ? (
                <button type="button" className="batch-file-button" disabled={busy} onClick={() => { void pickNativeFolder(); }}>
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>
                  <span>Choose folder</span>
                </button>
              ) : (
                <label className="batch-file-button">
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>
                  <span>Choose folder</span>
                  <input type="file" accept=".png,.jpg,.jpeg,.webp" multiple ref={node => { node?.setAttribute('webkitdirectory', ''); }} onChange={event => { setFiles(Array.from(event.target.files || []).filter(file => /\.(png|jpe?g|webp)$/i.test(file.name))); event.target.value = ''; }} />
                </label>
              )}
            </div><span role="status">{files.length.toLocaleString()} images selected</span></div> : <>
              <label>Prompts<textarea rows={9} value={promptText} onChange={event => setPromptText(event.target.value)} placeholder={'A vintage brass compass\n3 | A small woodland robot'} /></label>
              <label>Variations per prompt<input type="number" min={1} max={10000} value={variations} onChange={event => setVariations(Number(event.target.value))} /></label>
              <p>One prompt per line. Use “3 | prompt” to set a different count for a line. Each variation receives its own saved seed.</p>
              <p role="status">{promptInfo.error || `${totalPrompts.toLocaleString()} models`}</p>
              <label>Concept image model<select value={settings.concept_model} onChange={event => setSettings(previous => ({ ...previous, concept_model: event.target.value }))}><option value="flux2-klein-4b">FLUX.2 klein 4B</option><option value="flux2-klein-9b">FLUX.2 klein 9B</option></select></label>
            </>}
            <div className="batch-execution"><h4>Processing</h4><div className="batch-segments" role="group" aria-label="Processing mode">{(['tandem', 'parallel'] as const).map(value => <button key={value} aria-pressed={mode === value} onClick={() => setMode(value)}>{value === 'tandem' ? 'Tandem' : 'Parallel'}</button>)}</div>
              <p>{mode === 'tandem' ? 'Finish and save one model, release its worker, then start the next.' : 'Run independent workers together when free RAM and GPU memory permit.'}</p>
              {mode === 'parallel' && <><label className="batch-check"><input type="checkbox" checked={override} onChange={event => setOverride(event.target.checked)} />Override recommended worker count</label>
                <label>Requested workers<input type="number" min={1} max={8} value={workers} disabled={!override} onChange={event => setWorkers(Number(event.target.value))} /></label></>}
              <div className="batch-recommendation" role="status">{capacity ? <><strong>Recommended: {capacity.recommended_workers > 1 ? 'parallel' : 'tandem'} · {capacity.recommended_workers} worker{capacity.recommended_workers === 1 ? '' : 's'}</strong><p>{capacity.message}</p><small>Estimated current capacity: {capacity.estimated_capacity} · free RAM {(capacity.ram_free_mb / 1024).toFixed(1)} GiB{capacity.devices.map(device => ` · ${device.name}: ${(device.free_mb / 1024).toFixed(1)} GiB free`).join('')}</small></> : 'Hardware recommendation is unavailable. The scheduler will check resources before starting.'}</div>
            </div>
            <p className="batch-save-note">Saved automatically in Documents / Genie 3D / Projects / Groups. Failed items do not discard completed projects.</p>
            <button className="batch-primary liquid-glass-btn-primary" disabled={!ready || !name.trim() || busy || (mode === 'parallel' && override && (!Number.isInteger(workers) || workers < 1 || workers > 8))} onClick={() => { void create(); }}>Create group & start</button>
          </section><aside className="batch-settings"><span className="batch-eyebrow">HUNYUAN 3D 2.1</span><h4>Settings for every model</h4><GeometrySettingsControls value={{ ...settings, octree: settings.octree_res }} onChange={(field, value) => setSettings(previous => ({ ...previous, [field === 'octree' ? 'octree_res' : field]: value }))} />
            {experimentalTools && <><SurfaceFinishToggle checked={settings.surface_finish ?? false}
              options={settings.surface_finish_options ?? DEFAULT_SURFACE_OPTIONS}
              onChange={value => setSettings(previous => ({ ...previous, surface_finish: value, cadfit: value ? false : previous.cadfit }))}
              onOptions={value => setSettings(previous => ({ ...previous, surface_finish_options: value }))} />
            <label className="batch-check"><input type="checkbox" checked={settings.cadfit} onChange={event => setSettings(previous => ({ ...previous, cadfit: event.target.checked, surface_finish: event.target.checked ? false : previous.surface_finish }))} />CADFit finishing</label></>}
            <label className="batch-check"><input type="checkbox" checked={settings.generate_texture} onChange={event => setSettings(previous => ({ ...previous, generate_texture: event.target.checked }))} />UV textures</label>
          </aside></div>
        </> : !group ? <p role="status">Loading group project…</p> : <>
          <div className="batch-heading"><span className="batch-eyebrow">GROUP PROJECT</span><h3>{group.name}</h3><p>{group.total.toLocaleString()} models · {group.mode} · {group.effective_workers} worker{group.effective_workers === 1 ? '' : 's'}</p></div>
          <div className="batch-row batch-controls">{activeStatus(group.status) ? <button disabled={busy || group.status === 'CANCELLING'} onClick={() => { void action('cancel'); }}>Cancel remaining</button> : <>
            {group.status === 'AWAITING_3D' && <button disabled={busy} onClick={() => { void action('generate-3d'); }}>Generate 3D</button>}
            {group.status !== 'COMPLETED' && group.status !== 'AWAITING_3D' && <button disabled={busy || !group.total} onClick={() => { void action(group.status === 'DRAFT' ? 'start' : 'resume'); }}>{group.status === 'DRAFT' ? 'Start batch' : 'Resume unfinished'}</button>}
            {!!group.counts.FAILED && <button disabled={busy} onClick={() => { void action('retry'); }}>Retry failed items</button>}</>}
            <span className="batch-path" title={group.path}>{group.path}</span></div>
          <div className="batch-gallery">{group.items?.map((item, index) => <ItemCard key={item.id} group={group} item={item} itemNumber={page * PAGE_SIZE + index + 1} onOpen={openChild} />)}</div>
          <div className="batch-pagination"><button disabled={page === 0} onClick={() => setPage(value => value - 1)}>← Previous</button><span>Page {page + 1} of {Math.max(1, Math.ceil(group.total / PAGE_SIZE))}</span><button disabled={(page + 1) * PAGE_SIZE >= group.total} onClick={() => setPage(value => value + 1)}>Next →</button></div>
        </>}
      </main>
    </div>
  </ExpandedLibraryDialog>;
}
