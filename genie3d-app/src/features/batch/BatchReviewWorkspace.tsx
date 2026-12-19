import { companionWorkspace } from '../phone/workspaceDesktop';
import { useCompanionWorkspace } from '../phone/useCompanionWorkspace';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BatchGenerationSettings } from './BatchGenerationSettings';
import { GenerationHistoryRail, type HistoryPreview } from '../../components/GenerationHistoryRail';
import { ReferenceGenerationVisualizer } from '../../components/ReferenceGenerationVisualizer';
import { ThumbnailProgressPill } from '../../components/ThumbnailProgressPill';
import { generationLayout } from '../../components/generationLayout';
import { SubjectReviewTools, SubjectReviewStatus } from '../../components/SubjectReviewChrome';
import { SparklesIcon, LassoIcon, XIcon } from '../../components/icons/ToolIcons';
import { useProjectLibraryStore } from '../../store/useProjectLibraryStore';
import { useDevStore } from '../../store/useDevStore';
import { projectSessions } from '../projects/projectSessions';
import { useProjectNavigationGuard } from '../../store/useProjectExplorer';
import { BATCH_API, batchRequest, childProjectPath, uploadBatchImages } from './batchApi';
import type { BatchCapacity, BatchGroup, BatchItem } from './batchApi';
import {
  batchItemHasPreview,
  batchItemStatusLabel,
  batchReviewCount,
  batchWaitingMessage,
  isAwaiting3D,
  isBatchViewportLoading,
  resolveExecutionPlan,
  reviewImages,
  REVIEW_PAGE_SIZE,
  selectActiveBatchJob,
  validateBatchReview,
} from './batchReviewModel';
import type { BatchReviewDraft } from './batchReviewModel';
import { BatchReviewPreview, BatchReviewThumbnail } from './BatchReviewPreview';
import { BatchSubjectPreparation } from './batchSubjectPreparation';
import { BatchSheetDetection } from './batchSheets';
import type { SheetSource, RegionBounds } from './batchSheets';
import { BatchSheetEditor } from './BatchSheetEditor';
import './batchReview.css';

interface Props {
  draft: BatchReviewDraft; open: boolean; onClose: () => void;
  onChange: (update: (draft: BatchReviewDraft) => BatchReviewDraft) => void;
  onNotify: (message: string, warning?: boolean) => void;
  initialGroup?: BatchGroup | null;
  initialFocusItemId?: string | null;
  onStart3D?: (group: BatchGroup, focusItemId: string | null) => void;
}
const activeStatus = (status?: string) => ['RUNNING', 'WAITING', 'PAUSING', 'CANCELLING'].includes(status || '');
export function BatchReviewWorkspace({ draft, open, onClose, onChange, onNotify, initialGroup, initialFocusItemId, onStart3D }: Props) {
  const experimentalTools = useDevStore(state => state.experimentalTools);
  const [group, setGroup] = useState<BatchGroup | null>(() => (initialGroup && initialGroup.id === draft.groupId ? initialGroup : null));
  const [capacity, setCapacity] = useState<BatchCapacity | null>(null);
  const [grid, setGrid] = useState(false);
  const [reselectingId, setReselectingId] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [selectedJob, setSelectedJob] = useState<string | null>(() => initialFocusItemId ?? null);
  const [excludedFor3D, setExcludedFor3D] = useState<Set<string>>(() => new Set());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 900px)').matches);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  const [revision, setRevision] = useState(0);
  const importing = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);
  const lastMessage = useRef('');
  const returnFocus = useRef<HTMLElement | null>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const settingsRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const preparation = useRef<BatchSubjectPreparation | null>(null);
  const detection = useRef<BatchSheetDetection | null>(null);
  const [sheetEditorId, setSheetEditorId] = useState<string | null>(null);
  const navigationBlocked = busy ? 'Wait for the batch operation to finish.'
    : sheetEditorId || reselectingId ? 'Finish or cancel the current batch selection before navigating.' : '';
  useProjectNavigationGuard(async () => {
    if (navigationBlocked) throw new Error(navigationBlocked);
  }, navigationBlocked, open);
  const refreshProjects = useProjectLibraryStore(store => store.refresh);
  const selectedLocalIndex = (draft.kind === 'images' ? draft.images : draft.prompts).findIndex(item => item.id === draft.selectedId);
  const change = useCallback((update: (value: BatchReviewDraft) => BatchReviewDraft) => {
    onChange(value => value.id === draft.id ? update(value) : value);
  }, [draft.id, onChange]);

  useEffect(() => {
    const queue = new BatchSheetDetection((source, children) => change(value => {
      if (value.groupId || !value.images.some(item => item.id === source.id && !item.sheetChecked)) return value;
      if (value.images.length - 1 + children.length > 100000) children = [{ ...source, sheetChecked: true, selectionStatus: 'error', selectionError: 'Use at most 100,000 models per collection.' }];
      return { ...value, images: value.images.flatMap(item => item.id === source.id ? children : [item]),
        selectedId: value.selectedId === source.id ? children[0]?.id ?? null : value.selectedId };
    }));
    detection.current = queue;
    return () => { detection.current = null; queue.dispose(); };
  }, [draft.id, change]);
  useEffect(() => {
    detection.current?.sync(draft.images, open && draft.kind === 'images' && !draft.groupId && !sheetEditorId && !draft.images.some(item => item.selectionStatus === 'selecting'));
  }, [draft.images, draft.kind, draft.groupId, open, sheetEditorId]);

  useEffect(() => {
    const queue = new BatchSubjectPreparation(draft.id, (id, patch) => change(value => ({ ...value,
      images: value.images.map(image => image.id === id ? { ...image, ...patch } : image) })));
    preparation.current = queue;
    return () => { preparation.current = null; void queue.dispose(); };
  }, [draft.id, change]);
  useEffect(() => {
    preparation.current?.sync(draft.images.filter(item => item.sheetChecked), open && draft.kind === 'images' && !draft.groupId && !sheetEditorId && draft.images.every(item => !item.included || item.sheetChecked));
  }, [draft.images, draft.kind, draft.groupId, open, sheetEditorId]);

  const startedFromDraftRef = useRef(false);
  const autoEntered3DRef = useRef<string | null>(null);
  useEffect(() => {
    setGroup(initialGroup && initialGroup.id === draft.groupId ? initialGroup : null);
    setError(''); setGrid(false); setPage(0); setSelectedJob(initialFocusItemId ?? null); setExcludedFor3D(new Set()); lastMessage.current = '';
    startedFromDraftRef.current = !draft.groupId;
    autoEntered3DRef.current = null;
  }, [draft.id, draft.kind]);
  useEffect(() => {
    if (!draft.groupId && selectedLocalIndex >= 0) setPage(Math.floor(selectedLocalIndex / REVIEW_PAGE_SIZE));
  }, [selectedLocalIndex, draft.groupId, draft.kind]);
  useEffect(() => {
    setPage(0);
    setSelectedJob(initialFocusItemId ?? null);
    setExcludedFor3D(new Set());
  }, [draft.groupId, initialFocusItemId]);
  useEffect(() => {
    if (initialGroup && initialGroup.id === draft.groupId) {
      setGroup(previous => previous ?? initialGroup);
    }
  }, [draft.groupId, initialGroup]);
  useEffect(() => {
    if (!open) {
      startedFromDraftRef.current = false;
      return;
    }
    if (draft.groupId) startedFromDraftRef.current = false;
  }, [open, draft.groupId]);
  useEffect(() => {
    if (!open || draft.kind !== 'images' || !startedFromDraftRef.current || !group || !draft.groupId) return;
    if (group.id !== draft.groupId || autoEntered3DRef.current === group.id) return;
    if (group.status === 'RUNNING' || group.status === 'WAITING') {
      autoEntered3DRef.current = group.id;
      startedFromDraftRef.current = false;
      const focusId = group.items?.find(item => item.status === 'RUNNING' || item.status === 'QUEUED')?.id ?? group.items?.[0]?.id ?? null;
      onStart3D?.(group, focusId);
    }
  }, [open, draft.kind, draft.groupId, group, onStart3D]);
  useEffect(() => () => controllerRef.current?.abort(), []);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 900px)');
    const update = () => setNarrow(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    if (!open || !narrow || !settingsOpen) return;
    const panel = sidebarRef.current;
    const controls = () => Array.from(panel?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), summary') || []).filter(element => element.getClientRects().length > 0);
    controls()[0]?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const items = controls(), first = items[0], last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    panel?.addEventListener('keydown', trap);
    return () => panel?.removeEventListener('keydown', trap);
  }, [open, narrow, settingsOpen]);
  useEffect(() => {
    if (!open) return;
    returnFocus.current = document.activeElement as HTMLElement;
    workspaceRef.current?.focus();
    return () => { if (returnFocus.current?.isConnected) returnFocus.current.focus(); };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (sheetEditorId) setSheetEditorId(null);
      else if (reselectingId) setReselectingId(null);
      else if (settingsOpen) { setSettingsOpen(false); settingsRef.current?.focus(); }
      else if (!busy) onClose();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [open, settingsOpen, reselectingId, sheetEditorId, busy, onClose]);
  useEffect(() => {
    if (!open || !draft.groupId) return;
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const value = await batchRequest<BatchGroup>(`/${draft.groupId}?offset=${page * REVIEW_PAGE_SIZE}&limit=${REVIEW_PAGE_SIZE}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setGroup(value);
        if (value.message && value.message !== lastMessage.current && value.status !== 'DRAFT') {
          lastMessage.current = value.message; onNotify(value.message, value.status === 'WAITING');
        }
      } catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); }
      finally { if (!controller.signal.aborted) timer = setTimeout(poll, 1000); }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [open, draft.groupId, page, revision, onNotify]);
  const awaiting3D = isAwaiting3D(group);
  useEffect(() => {
    if (!open || (draft.groupId && !awaiting3D)) return;
    const controller = new AbortController();
    const query = new URLSearchParams({
      input_kind: draft.kind,
      stage: 'mesh',
      steps: String(draft.settings.steps),
      guidance: String(draft.settings.guidance),
      octree_res: String(draft.settings.octree_res),
      cadfit: String(draft.settings.cadfit),
      generate_texture: String(draft.settings.generate_texture),
      concept_model: draft.settings.concept_model,
    });
    const timer = setTimeout(() => {
      void batchRequest<BatchCapacity>(`/capacity?${query}`, { signal: controller.signal }).then(value => {
        if (!controller.signal.aborted) setCapacity(value);
      }).catch(() => { if (!controller.signal.aborted) setCapacity(null); });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, draft.kind, draft.settings, draft.groupId, awaiting3D]);

  const start = async () => {
    if (importing.current) return;
    const validation = validateBatchReview(draft);
    if (validation) { setError(validation); return; }
    if (draft.kind === 'images' && draft.images.some(item => item.included && !item.preparedFile)) {
      setError('Wait for subject selection, or retry / exclude images that could not be prepared.'); return;
    }
    importing.current = true; setBusy(true); setError('');
    const controller = new AbortController(); controllerRef.current = controller;
    const originSessionId = projectSessions.active()?.id;
    try {
      companionWorkspace.beginSubmission();
      let id = draft.groupId;
      if (!id) {
        const trimmedName = draft.name.trim();
        const fallbackSource = draft.kind === 'prompts'
          ? (draft.prompts.find(row => row.prompt.trim())?.prompt.trim().split(/\r?\n|\s+[—–-]\s+|,/)[0] || '').trim()
          : (draft.images.find(item => item.included)?.file.name || '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
        const resolvedName = (!trimmedName || trimmedName.toLowerCase() === 'batch project') && fallbackSource
          ? fallbackSource.replace(/\s+/g, ' ').slice(0, 48).trim()
          : trimmedName;
        const created = await batchRequest<BatchGroup>('', { method: 'POST', signal: controller.signal,
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: resolvedName, input_kind: draft.kind,
            settings: draft.settings, mode: draft.mode, workers: draft.workers, manual_override: draft.manualOverride,
            stop_after_concepts: draft.kind === 'prompts',
            prompts: draft.kind === 'prompts' ? draft.prompts.map(row => ({ prompt: row.prompt.trim(), count: row.count })) : [] }) });
        id = created.id; change(value => ({ ...value, name: created.name || resolvedName, groupId: created.id })); setGroup(created);
        if (originSessionId) projectSessions.setWorkspace(originSessionId, previous => ({ ...previous, batchGroupId: created.id }));
      }
      if (draft.kind === 'images') {
        const files = draft.images.filter(item => item.included).map(item => item.file);
        const report = await uploadBatchImages(id, files.slice(draft.copyCursor), done => {
          const cursor = draft.copyCursor + done;
          setCopyStatus(`Copying images ${cursor.toLocaleString()} / ${files.length.toLocaleString()}`);
          change(value => ({ ...value, copyCursor: cursor }));
        }, controller.signal, new Map(draft.images.filter(item => item.included && item.preparedFile).map(item => [item.file, item.preparedFile!])),
        new Map(draft.images.filter(item => item.included).map(item => [item.file, item])));
        if (report.rejected.length) onNotify(`${report.rejected.length} images were rejected. ${report.rejected.slice(0, 3).join(' • ')}`, true);
      }
      const copied = await batchRequest<BatchGroup>(`/${id}?limit=1`, { signal: controller.signal });
      if (!copied.total) throw new Error('No valid inputs were copied. This saved group remains available in Batch processing.');
      await batchRequest(`/${id}/start`, { method: 'POST', signal: controller.signal });
      companionWorkspace.confirmSubmission();
      setRevision(value => value + 1); void refreshProjects();
    } catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { importing.current = false; if (!controller.signal.aborted) { setBusy(false); setCopyStatus(''); } }
  };
  const generate3D = async (targetIds?: string[]) => {
    if (!draft.groupId || importing.current) return;
    const plan = resolveExecutionPlan(draft.mode, capacity, draft.workers, draft.manualOverride);
    const body: Record<string, unknown> = {
      mode: plan.mode,
      workers: plan.workers,
      manual_override: draft.manualOverride,
      settings: draft.settings,
    };
    if (targetIds && targetIds.length > 0) {
      body.item_ids = targetIds;
    } else if (excludedFor3D.size > 0) {
      const includedIds = (group?.items || [])
        .filter(item => item.status === 'CONCEPT_READY' && !excludedFor3D.has(item.id))
        .map(item => item.id);
      if (!includedIds.length) { setError('Include at least one reference image to generate 3D.'); return; }
      body.item_ids = includedIds;
    }
    importing.current = true; setBusy(true); setError('');
    try {
      const updated = await batchRequest<BatchGroup>(`/${draft.groupId}/generate-3d`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (updated && updated.id) setGroup(updated);
      if (!targetIds || targetIds.length !== 1) setSelectedJob(null);
      setRevision(value => value + 1);
      if (updated && updated.id && onStart3D) {
        const focusId = targetIds?.[0]
          ?? updated.items?.find(item => item.status === 'RUNNING' || item.status === 'QUEUED')?.id
          ?? updated.items?.[0]?.id
          ?? null;
        onStart3D(updated, focusId);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      importing.current = false; setBusy(false);
    }
  };
  const toggleExcludedFor3D = (itemId: string) => {
    setExcludedFor3D(previous => {
      const next = new Set(previous);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };
  const action = async (command: 'cancel' | 'resume' | 'retry') => {
    if (!draft.groupId || importing.current) return;
    importing.current = true; setBusy(true); setError('');
    try { await batchRequest(`/${draft.groupId}/${command}`, { method: 'POST' }); setRevision(value => value + 1); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { importing.current = false; setBusy(false); }
  };
  const addFiles = (files: File[]) => {
    if (draft.groupId) return;
    const added = reviewImages(files);
    if (added.length !== files.length) onNotify('Some files were skipped. Use PNG, JPEG or WebP images up to 32 MiB.', true);
    change(value => ({ ...value, images: [...value.images, ...added], selectedId: value.selectedId ?? added[0]?.id ?? null }));
  };
  const setKind = (kind: BatchReviewDraft['kind']) => {
    if (draft.groupId) return;
    setReselectingId(null);
    change(value => ({ ...value, kind, selectedId: kind === 'images' ? value.images[0]?.id ?? null : value.prompts[0]?.id ?? null }));
    setPage(0); setGrid(false);
  };
  const addPrompt = () => {
    const row = { id: crypto.randomUUID(), prompt: '', count: 1 };
    change(value => ({ ...value, prompts: [...value.prompts, row], selectedId: row.id }));
    setPage(Math.floor(draft.prompts.length / REVIEW_PAGE_SIZE)); setGrid(false);
  };

  const previewUrl = (item: BatchItem) => `${BATCH_API}/${draft.groupId}/items/${item.id}/preview?attempt=${item.attempt}&status=${item.status}&stage=${encodeURIComponent(item.stage || '')}`;
  const editImage = draft.images.find(item => item.id === sheetEditorId);
  const applyRegions = (sheet: SheetSource, regions: { bounds: RegionBounds; included: boolean }[] | null, reset = false) => {
    change(value => {
      if (value.groupId) return value;
      const retained = value.images.filter(item => item.sheet?.id === sheet.id);
      const used = new Set<string>();
      const children = regions ? regions.map(region => {
        const prior = !reset && retained.find(item => !used.has(item.id) && item.bounds?.every((n,i) => n === region.bounds[i]));
        if (prior) { used.add(prior.id); return { ...prior, included: region.included }; }
        return { id: crypto.randomUUID(), file: sheet.file, sheet, sheetChecked: true, bounds: region.bounds, included: region.included };
      }) : [{ id: crypto.randomUUID(), file: sheet.file, sheet, sheetChecked: true, included: true }];
      let inserted = false;
      const images = value.images.flatMap(item => {
        if ((item.sheet?.id ?? item.id) !== sheet.id) return [item];
        if (inserted) return [];
        inserted = true; return children;
      });
      return inserted && images.length <= 100000 ? { ...value, images, selectedId: children[0]?.id ?? null } : value;
    });
    setSheetEditorId(null);
  };
  useCompanionWorkspace(!open ? null : {
    screen: 'batch', priority: 100,
    authority: draft,
    view: { project: draft.name, mode: 'Batch processing', stage: draft.groupId ? 'Batch generation' : 'Batch review', prompt: draft.kind === 'prompts' ? draft.prompts.find(item => item.id === draft.selectedId)?.prompt || '' : '',
      inputs: draft.groupId ? (group?.items || []).map((item, order) => ({ id: item.id, name: `${item.name} · ${item.stage || item.status}`, selected: false, role: 'staged' as const, order, preview: companionWorkspace.preview(`${item.id}:${item.attempt}:${item.status}:${item.stage}`, previewUrl(item)) }))
        : draft.kind === 'images' ? draft.images.slice(page * REVIEW_PAGE_SIZE, (page + 1) * REVIEW_PAGE_SIZE).map((item, order) => ({ id: item.id, name: `${item.file.name} · ${item.selectionStatus || 'pending subject selection'}`, selected: item.included, role: 'staged' as const, order: page * REVIEW_PAGE_SIZE + order,
          preview: companionWorkspace.preview(`${item.id}:${item.preparedFile ? 'prepared' : 'source'}`, item.preparedFile || item.file) }))
        : draft.prompts.slice(page * REVIEW_PAGE_SIZE, (page + 1) * REVIEW_PAGE_SIZE).map((item, order) => ({ id: item.id, name: `Prompt ${page * REVIEW_PAGE_SIZE + order + 1} × ${item.count}`, selected: true, role: 'staged' as const, order: page * REVIEW_PAGE_SIZE + order })),
      fields: [{ id: 'mode', label: 'Execution', value: draft.mode, readOnly: Boolean(draft.groupId) && !awaiting3D, options: [{ id: 'tandem', label: 'Tandem' }, { id: 'parallel', label: 'Simultaneous' }] },
        { id: 'steps', label: 'Inference steps', value: draft.settings.steps, min: 10, max: 75, step: 1, readOnly: Boolean(draft.groupId) && !awaiting3D },
        { id: 'guidance', label: 'Guidance scale', value: draft.settings.guidance, min: 1, max: 10, step: 0.5, readOnly: Boolean(draft.groupId) && !awaiting3D },
        { id: 'octree_res', label: 'Octree resolution', value: draft.settings.octree_res, min: 128, max: 512, step: 64, readOnly: Boolean(draft.groupId) && !awaiting3D },
        { id: 'texture', label: 'UV Textures', value: draft.settings.generate_texture, readOnly: Boolean(draft.groupId) && !awaiting3D },
        ...(experimentalTools ? [{ id: 'cadfit', label: 'CADFit', value: draft.settings.cadfit, readOnly: Boolean(draft.groupId) && !awaiting3D }] : []),
        { id: 'manual_workers', label: 'Manual worker override', value: draft.manualOverride, readOnly: Boolean(draft.groupId) && !awaiting3D },
        { id: 'workers', label: 'Parallel workers', value: draft.workers, min: 1, max: 8, step: 1, readOnly: (Boolean(draft.groupId) && !awaiting3D) || !draft.manualOverride || draft.mode !== 'parallel' },
        { id: 'page', label: 'Review page', value: page + 1, min: 1, max: Math.max(1, Math.ceil((draft.groupId ? group?.total || 0 : draft.kind === 'images' ? draft.images.length : draft.prompts.length) / REVIEW_PAGE_SIZE)), step: 1 }],
      actions: draft.groupId ? [
        { id: 'start', label: 'Continue import and start', enabled: !busy && group?.status === 'DRAFT' },
        ...(awaiting3D ? [{ id: 'generate-3d', label: 'Generate 3D', enabled: !busy }] : []),
        { id: 'cancel', label: 'Cancel remaining jobs', enabled: !busy && activeStatus(group?.status) && group?.status !== 'CANCELLING' },
        { id: 'resume', label: 'Resume unfinished jobs', enabled: !busy && Boolean(group) && !activeStatus(group?.status) && !awaiting3D && group?.status !== 'DRAFT' && !(group?.status === 'COMPLETED' && !group?.counts.CANCELLED && !group?.counts.QUEUED) },
        { id: 'retry', label: `Retry ${group?.counts.FAILED || 0} failed items`, enabled: !busy && Boolean(group?.counts.FAILED) },
        ...(group?.items || []).filter(item => item.result?.project).map(item => ({ id: `open:${item.id}`, label: `Open ${item.name} in workspace`, enabled: !busy })),
      ]
        : [{ id: 'start', label: 'Start individual batch jobs', enabled: !busy && !validateBatchReview(draft) && (draft.kind !== 'images' || draft.images.every(item => !item.included || Boolean(item.preparedFile))), reason: validateBatchReview(draft) || 'Wait for subject selection on each included image.' },
          ...draft.images.slice(page * REVIEW_PAGE_SIZE, (page + 1) * REVIEW_PAGE_SIZE).map((item, index) => ({ id: `include:${item.id}`, label: `${item.included ? 'Exclude' : 'Include'} image ${page * REVIEW_PAGE_SIZE + index + 1}`, enabled: !busy })),
          ...draft.prompts.slice(page * REVIEW_PAGE_SIZE, (page + 1) * REVIEW_PAGE_SIZE).map((item, index) => ({ id: `select:${item.id}`, label: `Review prompt ${page * REVIEW_PAGE_SIZE + index + 1}`, enabled: !busy }))],
      ...(group ? { job: { id: group.id, state: group.status, progress: group.progress } } : {}),
      notice: [error, copyStatus, group?.message, `${batchReviewCount(draft)} individual jobs; batch images are not fused multi-view inputs.`].filter(Boolean).join(' ') },
    edit: (field, value) => {
      if (field === 'page') { setPage(Number(value) - 1); return; }
      if ((draft.groupId && !awaiting3D) || busy) throw new Error('Batch settings are locked while running.');
      if (field === 'manual_workers') change(draft => ({ ...draft, manualOverride: Boolean(value) }));
      else if (field === 'workers') change(draft => ({ ...draft, workers: Number(value) }));
      else if (field === 'texture' || (field === 'cadfit' && experimentalTools)) change(draft => ({ ...draft, settings: { ...draft.settings, [field === 'texture' ? 'generate_texture' : 'cadfit']: Boolean(value) } }));
      else if (field === 'mode') change(draft => ({ ...draft, mode: value as 'tandem' | 'parallel' }));
      else if (field === 'steps' || field === 'guidance' || field === 'octree_res') change(draft => ({ ...draft, settings: { ...draft.settings, [field]: Number(value) } }));
    },
    act: async id => {
      if (id === 'start') await start();
      else if (id === 'generate-3d') await generate3D();
      else if (id === 'cancel' || id === 'resume' || id === 'retry') await action(id);
      else if (id.startsWith('select:')) change(draft => ({ ...draft, selectedId: id.slice(7) }));
      else if (id.startsWith('open:') && group) { const item = group.items?.find(item => item.id === id.slice(5)); if (!item?.result?.project) throw new Error('Batch result is not available.'); await companionWorkspace.openProject(childProjectPath(group, item)); onClose(); }
      else if (id.startsWith('include:')) change(draft => ({ ...draft, images: draft.images.map(item => item.id === id.slice(8) ? { ...item, included: !item.included } : item) }));
    },
  });

  if (!open) return null;
  const locked = !!draft.groupId;
  const localItems = draft.kind === 'images' ? draft.images : draft.prompts;
  const total = locked ? group?.total ?? 0 : localItems.length;
  const pages = Math.max(1, Math.ceil(total / REVIEW_PAGE_SIZE));
  const localPage = localItems.slice(page * REVIEW_PAGE_SIZE, (page + 1) * REVIEW_PAGE_SIZE);
  const image = draft.images.find(item => item.id === draft.selectedId) ?? draft.images[0];
  const reselecting = !!image && reselectingId === image.id;
  const prompt = draft.prompts.find(item => item.id === draft.selectedId) ?? draft.prompts[0];
  const job = selectActiveBatchJob(group?.items, selectedJob);
  const viewportLoading = locked && (busy || isBatchViewportLoading(group, job, selectedJob));
  const waitingMessage = locked ? batchWaitingMessage(group, job) : undefined;
  const count = batchReviewCount(draft);
  const ready = !validateBatchReview(draft);
  const preparing = !locked && draft.kind === 'images' && draft.images.some(item => item.included && !item.preparedFile);
  const preparedCount = draft.images.filter(item => item.included && item.preparedFile).length;
  const preparationFailed = draft.images.find(item => item.included && item.selectionStatus === 'error');
  const readyOnPage = (group?.items || []).filter(item => item.status === 'CONCEPT_READY');
  const totalConceptReady = group?.counts?.CONCEPT_READY ?? readyOnPage.length;
  const excludedReadyOnPage = readyOnPage.filter(item => excludedFor3D.has(item.id)).length;
  const includedReadyCount = Math.max(0, totalConceptReady - excludedReadyOnPage);
  const openChildProject = (item: BatchItem) => {
    if (!group || !item.result?.project || busy) return;
    const path = childProjectPath(group, item);
    onClose();
    window.dispatchEvent(new CustomEvent('genie:open-saved-project', { detail: path }));
  };
  const completedBatch = group?.status === 'COMPLETED' && !group.counts.CANCELLED && !group.counts.QUEUED && !awaiting3D;
  const canOpenSelectedProject = Boolean(locked && completedBatch && job?.status === 'SUCCEEDED' && job?.result?.project);
  const primary = () => {
    if (!locked || group?.status === 'DRAFT') void start();
    else if (activeStatus(group?.status)) void action('cancel');
    else if (awaiting3D) void generate3D();
    else if (canOpenSelectedProject && job) openChildProject(job);
    else void action('resume');
  };
  const railArtifacts: HistoryPreview[] = locked
    ? (group?.items || []).map((item, index) => {
      const running = item.status === 'RUNNING';
      const hasPreview = batchItemHasPreview(item);
      const excluded = awaiting3D && item.status === 'CONCEPT_READY' && excludedFor3D.has(item.id);
      return {
        id: item.id,
        label: item.name,
        itemNumber: page * REVIEW_PAGE_SIZE + index + 1,
        isLoading: running,
        progress: running ? Math.round(Math.min(100, Math.max(0, (item.progress || 0) * 100))) : undefined,
        previewUrl: hasPreview ? previewUrl(item) : undefined,
        statusText: running || item.status === 'SUCCEEDED' || item.status === 'CONCEPT_READY' ? undefined : batchItemStatusLabel(item.status),
        statusTone: item.status === 'FAILED' ? 'error' : item.status === 'QUEUED' ? 'queued' : 'muted',
        className: excluded ? 'is-excluded' : undefined,
      };
    })
    : localPage.map((item, index) => {
      const itemNumber = page * REVIEW_PAGE_SIZE + index + 1;
      if ('file' in item) {
        return {
          id: item.id,
          label: item.file.name,
          itemNumber,
          isLoading: item.selectionStatus === 'selecting',
          statusTone: item.selectionStatus === 'error' ? 'error' : undefined,
          className: !item.included ? 'is-excluded' : undefined,
          renderMedia: () => <BatchReviewThumbnail file={item.preparedFile || item.file} label={item.file.name} />,
        };
      }
      return {
        id: item.id,
        label: item.prompt || `Prompt ${itemNumber}`,
        itemNumber,
        className: 'is-prompt-tile',
        renderMedia: () => (
          <span className="br-prompt-card">
            <strong>{item.prompt || 'Describe an object'}</strong>
            <small>{item.count} variation{item.count === 1 ? '' : 's'}</small>
          </span>
        ),
      };
    });
  const selectedRailId = locked ? (job?.id ?? null) : (draft.selectedId ?? localItems[0]?.id ?? null);
  return <section ref={workspaceRef} tabIndex={-1} className={`batch-review${settingsOpen ? ' br-settings-open' : ''}`} aria-label="Batch review workspace">
    {editImage && !locked && <BatchSheetEditor key={editImage.id} image={editImage}
      siblings={draft.images.filter(item => (item.sheet?.id ?? item.id) === (editImage.sheet?.id ?? editImage.id))}
      modelBusy={draft.images.some(item => item.selectionStatus === 'selecting' || (item.included && !item.sheetChecked)) && !draft.images.some(item => item.selectionError?.includes('Detection paused'))}
      onApply={applyRegions} onClose={() => setSheetEditorId(null)} />}
    <header className="br-toolbar" data-guide-anchor="batch-review" style={generationLayout.toolbar} inert={!!editImage}>
      <button
        type="button"
        className="btn btn-ghost br-back-btn"
        style={{ ...generationLayout.toolbarButton, display: 'inline-flex', alignItems: 'center', gap: 6 }}
        disabled={busy}
        aria-label={locked && onStart3D ? 'Back to 3D viewport' : 'Close batch review'}
        title={locked && onStart3D ? 'Back to 3D viewport (Esc)' : 'Close batch review (Esc)'}
        onClick={() => { if (!busy) onClose(); }}
      >
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="m15 18-6-6 6-6" />
        </svg>
        <span>Back</span>
      </button>
      {!locked && draft.kind === 'images' && <button className="btn btn-ghost" style={generationLayout.toolbarButton}
        disabled={!image?.sheetChecked || busy}
        onClick={() => { setReselectingId(null); setSheetEditorId(image.id); }}>Sheet regions</button>}
      {!locked && draft.kind === 'images' && <button className="btn btn-primary" style={{ ...generationLayout.toolbarButton, padding: '0 14px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 6 }} disabled={!image || image.selectionStatus === 'selecting'} onClick={() => { setReselectingId(null); if (image) preparation.current?.retry(image.id); }}><SparklesIcon size={14} />Auto Select</button>}
      {!locked && draft.kind === 'images' && <button className="btn btn-ghost" style={{ ...generationLayout.toolbarButton, display: 'inline-flex', alignItems: 'center', gap: 6 }} disabled={!image?.preparedFile || image.selectionStatus === 'selecting'} aria-pressed={reselecting} onClick={() => { setGrid(false); setReselectingId(reselecting ? null : image.id); }}>{reselecting ? <XIcon size={12} /> : <LassoIcon size={14} />}{reselecting ? 'Cancel' : 'Reselect'}</button>}
      {!locked && <div className="br-input-tabs" role="group" aria-label="Batch input type">
        <button className="btn btn-ghost" aria-pressed={draft.kind === 'images'} onClick={() => setKind('images')}>Images</button>
        <button className="btn btn-ghost" aria-pressed={draft.kind === 'prompts'} onClick={() => setKind('prompts')}>Prompts</button>
      </div>}
      {!locked && (draft.kind === 'images' ? <label className="btn btn-ghost br-add-files">+ Add images<input type="file" multiple accept=".png,.jpg,.jpeg,.webp" onChange={event => { addFiles(Array.from(event.target.files || [])); event.target.value = ''; }} /></label> : <button className="btn btn-ghost" style={generationLayout.toolbarButton} onClick={addPrompt}>+ Add prompt</button>)}
      <button className="btn-icon" aria-label={grid ? 'Large preview' : 'Collection grid'} title={grid ? 'Large preview' : 'Collection grid'} aria-pressed={grid} onClick={() => setGrid(value => !value)}><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="7.5" height="7.5" rx="1.5" /><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5" /><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5" /><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5" /></svg></button>
      {locked && job?.status === 'SUCCEEDED' && job?.result?.project && (
        <button
          type="button"
          className="btn btn-ghost br-open-project-btn"
          style={{ ...generationLayout.toolbarButton, display: 'inline-flex', alignItems: 'center', gap: 6 }}
          disabled={busy}
          onClick={() => openChildProject(job)}
        >
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 4h6v6M20 4 10 14" /><path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" />
          </svg>
          <span>Open project</span>
        </button>
      )}
      {awaiting3D && job?.status === 'CONCEPT_READY' && <button className="btn btn-ghost" style={generationLayout.toolbarButton} aria-pressed={excludedFor3D.has(job.id)} onClick={() => toggleExcludedFor3D(job.id)}>{excludedFor3D.has(job.id) ? 'Include' : 'Exclude'}</button>}
      {!locked && draft.kind === 'images' && image && <button className="btn btn-ghost" style={generationLayout.toolbarButton} aria-pressed={!image.included} onClick={() => change(value => ({ ...value, images: value.images.map(item => item.id === image.id ? { ...item, included: !item.included } : item) }))}>{image.included ? 'Exclude' : 'Include'}</button>}
      <button ref={settingsRef} className="btn btn-ghost br-settings-toggle" style={generationLayout.toolbarButton} aria-expanded={settingsOpen} onClick={() => setSettingsOpen(value => !value)}>Settings</button>
      <span className="br-title"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="7.5" height="7.5" rx="1.5" /><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5" /><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5" /><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5" /></svg>Batch processing</span>
    </header>
    <div className="br-layout" inert={!!editImage}>
      {!locked && draft.kind === 'images' && <SubjectReviewTools reselecting={reselecting} selecting={image?.selectionStatus === 'selecting'}
        canReselect={!!image?.preparedFile} canRemove={!!image}
        onReselect={() => { setGrid(false); setReselectingId(image.id); }} onAutoSelect={() => { setReselectingId(null); if (image) preparation.current?.retry(image.id); }}
        onRemove={() => { setReselectingId(null); change(value => { const images = value.images.filter(item => item.id !== image.id); return { ...value, images, selectedId: images[0]?.id ?? null }; }); }} />}
      <main className="br-main" inert={narrow && settingsOpen}>
        {!locked && draft.kind === 'images' && <SubjectReviewStatus error={image?.selectionStatus === 'error'} message={reselecting ? 'Draw a loop around the subject you want, then release.' : image?.selectionError || (image?.preparedFile ? 'Object isolated. Review any thumbnail or generate when all photos are ready.' : image?.selectionStatus === 'selecting' ? 'Selecting subject…' : 'Preparing subject selection…')} />}
        {error && <p role="alert" className="br-error">{error}</p>}
        {copyStatus && <p role="status" className="br-notice">{copyStatus}</p>}
        {preparationFailed && !locked && (grid || image?.id !== preparationFailed.id) && <p className="br-notice" role="status"><button className="btn btn-ghost" onClick={() => { change(value => ({ ...value, selectedId: preparationFailed.id })); setGrid(false); }}>Review failed image</button></p>}
        {!grid && <div className="br-stage">
          {locked ? (
            viewportLoading ? (
              <ReferenceGenerationVisualizer
                model={draft.settings.concept_model}
                progress={job?.status === 'RUNNING'
                  ? { percent: Math.round(Math.min(100, Math.max(0, (job.progress || 0) * 100))), stage: job.stage || 'Generating' }
                  : { percent: null, stage: 'Starting' }}
              />
            ) : job?.status === 'FAILED' ? (
              <div className="br-stage-state">
                <span className="reference-progress-pill br-state-pill is-error">Failed</span>
                {job.error && <p role="alert" className="br-error">{job.error}</p>}
              </div>
            ) : job && !batchItemHasPreview(job) ? (
              <div className="br-stage-state">
                <span className="reference-progress-pill br-state-pill" role="status">{waitingMessage || batchItemStatusLabel(job.status) || 'Queued'}</span>
              </div>
            ) : (
              <>
                <BatchReviewPreview url={job ? previewUrl(job) : undefined} label={job?.name || 'Batch preview'} waiting={!job?.result && job?.status !== 'FAILED'} />
                {waitingMessage && (
                  <span className="reference-progress-pill br-state-pill br-state-pill-overlay" role="status">{waitingMessage}</span>
                )}
              </>
            )
          ) : draft.kind === 'images' ? <>
            <BatchReviewPreview key={`${image?.id}-${reselecting}`} file={reselecting ? image?.file : image?.preparedFile || image?.file} subject={!!image?.preparedFile} label={image?.file.name || 'Image preview'} reselecting={reselecting} onReselect={(polygon, box) => { if (image) preparation.current?.reselect(image.id, polygon, box); setReselectingId(null); }} />
            {image?.selectionError && <p className="br-error" role="alert">{image.selectionError} <button className="btn btn-ghost" onClick={() => preparation.current?.retry(image.id)}>Retry subject selection</button></p>}
          </> : <div className="br-prompt-stage">
            {prompt ? <div className="br-composer">
              <label htmlFor={`batch-prompt-${prompt.id}`}>Prompt {draft.prompts.indexOf(prompt) + 1}</label>
              <textarea id={`batch-prompt-${prompt.id}`} rows={5} maxLength={4000} placeholder="Describe an object to add to this collection" value={prompt.prompt} onChange={event => change(value => ({ ...value, prompts: value.prompts.map(row => row.id === prompt.id ? { ...row, prompt: event.target.value } : row) }))} />
              <div className="br-composer-controls"><label>Variations<input aria-label="Variations for selected prompt" type="number" min={1} max={10000} value={prompt.count} onChange={event => change(value => ({ ...value, prompts: value.prompts.map(row => row.id === prompt.id ? { ...row, count: Number(event.target.value) } : row) }))} /></label>
                <button className="btn btn-ghost" onClick={() => { change(value => { const prompts = value.prompts.filter(row => row.id !== prompt.id); return { ...value, prompts, selectedId: prompts[0]?.id ?? null }; }); setPage(0); }}>Remove prompt</button></div>
            </div> : null}
          </div>}
        </div>}
        {grid ? (
          <div className="br-grid" aria-label="Collection overview">
            {locked ? group?.items?.map((item, index) => {
              const running = item.status === 'RUNNING';
              const hasPreview = batchItemHasPreview(item);
              const statusText = running || item.status === 'SUCCEEDED' || item.status === 'CONCEPT_READY' ? undefined : batchItemStatusLabel(item.status);
              const selected = job?.id === item.id;
              const excluded = awaiting3D && item.status === 'CONCEPT_READY' && excludedFor3D.has(item.id);
              return <div key={item.id} className={`br-card${selected ? ' is-selected' : ''}${excluded ? ' is-excluded' : ''}`}>
                <span className={`artifact-index${item.status === 'FAILED' ? ' is-error' : ''}`} aria-hidden="true">{page * REVIEW_PAGE_SIZE + index + 1}</span>
                {selected && <span className="artifact-check" aria-hidden="true">✓</span>}
                <button aria-label={`Inspect ${item.name}`} aria-pressed={selected} onClick={() => { setSelectedJob(item.id); setGrid(false); }}>
                  <span className="br-thumb-art">
                    {running && !hasPreview && <ReferenceGenerationVisualizer compact />}
                    {hasPreview && <img loading="lazy" src={previewUrl(item)} alt={item.name} onLoad={event => { event.currentTarget.style.visibility = 'visible'; }} onError={event => { event.currentTarget.style.visibility = 'hidden'; }} />}
                    {running && <ThumbnailProgressPill progress={item.progress * 100} label={`${item.name} progress`} />}
                    {statusText && <span className={`artifact-status-center${hasPreview ? ' has-backdrop' : ''}${item.status === 'FAILED' ? ' is-error' : ''}`}>{statusText}</span>}
                  </span>
                </button>
                {awaiting3D && item.status === 'CONCEPT_READY' && (
                  <label className="br-include">
                    <input type="checkbox" aria-label={`Include ${item.name} for 3D generation`} checked={!excluded} onChange={() => toggleExcludedFor3D(item.id)} />
                  </label>
                )}
                {item.status === 'SUCCEEDED' && item.result?.project && (
                  <div className="br-card-actions">
                    <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => openChildProject(item)}>Open project</button>
                  </div>
                )}
              </div>;
            }) : localPage.map((item, index) => {
              const selected = draft.selectedId === item.id;
              return <div key={item.id} className={`br-card${selected ? ' is-selected' : ''}${'included' in item && !item.included ? ' is-excluded' : ''}`}>
                <span className={`artifact-index${'file' in item && item.selectionStatus === 'error' ? ' is-error' : ''}`} aria-hidden="true">{page * REVIEW_PAGE_SIZE + index + 1}</span>
                {selected && <span className="artifact-check" aria-hidden="true">✓</span>}
                <button title={'file' in item ? item.file.name : undefined} aria-label={`Inspect ${'file' in item ? item.file.name : item.prompt || 'Untitled prompt'}`} aria-pressed={selected} onClick={() => { setReselectingId(null); change(value => ({ ...value, selectedId: item.id })); setGrid(false); }}>
                  {'file' in item ? <BatchReviewThumbnail file={item.preparedFile || item.file} label={item.file.name} /> : <span className="br-prompt-card"><span>Prompt {draft.prompts.indexOf(item) + 1}</span><strong>{item.prompt || 'Describe an object'}</strong><small>{item.count} variation{item.count === 1 ? '' : 's'}</small></span>}
                  {'file' in item && <span className="br-card-name">{item.file.name}</span>}
                </button>
                {'included' in item && <label className="br-include"><input type="checkbox" aria-label={`Include ${item.file.name}`} checked={item.included} onChange={event => change(value => ({ ...value, images: value.images.map(row => row.id === item.id ? { ...row, included: event.target.checked } : row) }))} /></label>}
              </div>;
            })}
          </div>
        ) : (
          <GenerationHistoryRail
            className="br-filmstrip-rail"
            label="Independent batch items"
            artifacts={railArtifacts}
            selectedId={selectedRailId}
            onSelect={id => {
              if (locked) {
                setSelectedJob(id);
                setGrid(false);
              } else {
                setReselectingId(null);
                change(value => ({ ...value, selectedId: id }));
                setGrid(false);
              }
            }}
            hasPrevPage={page > 0}
            hasNextPage={page + 1 < pages}
            onPrevPage={() => { setPage(value => Math.max(0, value - 1)); setSelectedJob(null); }}
            onNextPage={() => { setPage(value => Math.min(pages - 1, value + 1)); setSelectedJob(null); }}
          />
        )}
        {pages > 1 && <div className="br-pagination"><button className="btn btn-ghost" aria-label="Previous page" disabled={page === 0} onClick={() => { setPage(value => value - 1); setSelectedJob(null); }}>←</button><span>{page + 1} / {pages}</span><button className="btn btn-ghost" aria-label="Next page" disabled={page + 1 >= pages} onClick={() => { setPage(value => value + 1); setSelectedJob(null); }}>→</button></div>}
      </main>
      {settingsOpen && <button className="br-settings-backdrop" aria-label="Close batch settings" onClick={() => setSettingsOpen(false)} />}
      <aside ref={sidebarRef} className="br-sidebar" style={{ ...generationLayout.sidebar, display: narrow && !settingsOpen ? 'none' : 'flex', width: narrow ? 'min(320px,90%)' : 320 }} role={narrow && settingsOpen ? 'dialog' : undefined} aria-modal={narrow && settingsOpen ? true : undefined} aria-label="Batch generation settings">
        <div className="br-sidebar-scroll" style={generationLayout.body}>
          {narrow && <button className="btn btn-ghost br-sidebar-close" onClick={() => { setSettingsOpen(false); settingsRef.current?.focus(); }}>Close settings ×</button>}
          <BatchGenerationSettings draft={draft} onChange={change} capacity={capacity} disabled={busy || (locked && !awaiting3D)} locked={locked}
            menuActions={[
              ...(awaiting3D && job?.status === 'CONCEPT_READY' && includedReadyCount > 1
                ? [{ label: 'Generate this item only', disabled: busy, onClick: () => void generate3D([job.id]) }] : []),
              ...(group?.counts.FAILED
                ? [{ label: `Retry ${group.counts.FAILED} failed items`, disabled: busy, onClick: () => void action('retry') }] : []),
            ]} />
        </div>
        <footer className="br-sidebar-footer" style={generationLayout.footer}>
          <button className="btn btn-primary liquid-glass-btn-primary" style={generationLayout.generateButton} disabled={busy || preparing || reselecting || (!locked && !ready) || (locked && !group) || group?.status === 'CANCELLING' || (awaiting3D && includedReadyCount === 0) || (completedBatch && !canOpenSelectedProject)} onClick={primary}>
            {busy
              ? copyStatus || 'Starting…'
              : preparing
                ? `Preparing photos · ${preparedCount} / ${count}`
                : !locked
                  ? draft.kind === 'prompts' ? `Generate concepts · ${count} →` : `Start batch · ${count} models →`
                  : group?.status === 'DRAFT'
                    ? 'Continue import & start →'
                    : activeStatus(group?.status)
                      ? group?.status === 'CANCELLING' ? 'Cancelling…' : 'Cancel remaining'
                      : awaiting3D
                        ? includedReadyCount > 0 ? `Generate 3D (${includedReadyCount}) →` : 'Select items to generate'
                        : completedBatch
                          ? canOpenSelectedProject ? 'Open project →' : 'Batch complete'
                          : 'Resume unfinished →'}
          </button>
        </footer>
      </aside>
    </div>
  </section>;
}
