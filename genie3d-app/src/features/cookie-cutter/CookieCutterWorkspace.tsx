import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { DEFAULT_SETTINGS, DEFAULT_DETAILS, DRAFT_KEY, SETTING_LIMITS, bounds, outlineSvg, parseDesign, sampleOutline, validateOutline, validateSettings, validateDetails } from './model';
import type { CutterDesign, CutterSettings, CutterDetails, DetailPath, Point } from './model';
import { traceMask, prepareOutline } from './trace';
import type { TraceMode } from './trace';
import { decodeCutterImage, extractCutterSubject, prepareCutterDrawing } from './image';
import type { CutterImage } from './image';
import { cutterStlBlob, exportCutter3mf, saveCutterBlob, sendCutterToSlicer } from './export';
import type { CutterMesh } from './geometry';
import { CutterPreview } from './CutterPreview';
import { OutlineEditor } from './OutlineEditor';
import { DetailEditor } from './DetailEditor';
import { generateCutterImage } from './intake';
import type { CutterInput } from './intake';
import { generationLayout } from '../../components/generationLayout';
import { CutterSaveExport } from './CutterSaveExport';
import type { CutterExportKind } from './CutterSaveExport';
import { createCutterHistory, cutterHistoryReducer } from './history';
import { DEFAULT_CURVATURE, validateCurvature } from './curves';
import { useProjectStore } from '../../store/useProjectStore';
import { useViewportEdits } from '../../store/useViewportEdits';
import { useProjectExplorer, useProjectNavigationGuard } from '../../store/useProjectExplorer';
import { ProjectExplorerToggle } from '../../components/ProjectExplorer';
import type { CutterProject } from './project';
import { adjustmentSummary } from './printFit';
import { commitNumericDraft, parseLiveNumericDraft, resolveSimplificationSource } from './numericInput';
import { CutterStylePicker } from './CutterStylePicker';
import { cricutSvg } from './cricut';
import './cookieCutter.css';

function initialDraft(): { design: CutterDesign; warning: string } {
  try { const saved = localStorage.getItem(DRAFT_KEY); if (saved) return { design: parseDesign(saved), warning: '' }; }
  catch { return { design: { version: 1, name: 'Cookie cutter', points: [], settings: { ...DEFAULT_SETTINGS } }, warning: 'The saved draft could not be read. Open an exported design to recover it.' }; }
  return { design: { version: 1, name: 'Cookie cutter', points: [], settings: { ...DEFAULT_SETTINGS }, curvature: DEFAULT_CURVATURE }, warning: '' };
}
const LABELS: Record<keyof CutterSettings, string> = { size: 'Cookie size', height: 'Cutter height', wall: 'Wall thickness', edge: 'Cutting edge', rim: 'Grip width' };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function NumericDraftInput({ ariaLabel, min, max, step, value, disabled, onCheckpoint, onChangeValue }: {
  ariaLabel: string; min: number; max: number; step: number; value: number; disabled?: boolean;
  onCheckpoint?: () => void; onChangeValue: (next: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return <input
    aria-label={ariaLabel}
    type="number"
    min={min}
    max={max}
    step={step}
    value={draft !== null ? draft : (Number.isFinite(value) ? String(value) : '')}
    disabled={disabled}
    onPointerDown={() => onCheckpoint?.()}
    onFocus={() => { onCheckpoint?.(); setDraft(Number.isFinite(value) ? String(value) : ''); }}
    onChange={event => {
      const nextRaw = event.target.value;
      setDraft(nextRaw);
      const live = parseLiveNumericDraft(nextRaw, min, max);
      if (live !== null) onChangeValue(live);
    }}
    onBlur={() => {
      if (draft === null) return;
      onChangeValue(commitNumericDraft(draft, value, min, max));
      setDraft(null);
    }}
    onKeyDown={event => {
      if (event.key === 'Enter' && draft !== null) {
        onChangeValue(commitNumericDraft(draft, value, min, max));
        setDraft(null);
        event.currentTarget.blur();
      } else if (event.key === 'Escape') {
        setDraft(null);
        event.currentTarget.blur();
      }
    }}
  />;
}
export interface CutterWorkspaceNavigation {
  preview: boolean;
  details: boolean;
  canPreview: boolean;
  blocked: string;
  show: (view: 'editor' | 'preview' | 'outline' | 'details') => void;
}
export function CookieCutterWorkspace({ onClose, initialInput, projectManaged = false, active = true, onNavigationChange }: {
  onClose: () => void; initialInput?: CutterInput; projectManaged?: boolean; active?: boolean;
  onNavigationChange?: (navigation: CutterWorkspaceNavigation | null) => void;
}) {
  const [projectInitial] = useState(() => projectManaged ? useProjectStore.getState().cutterProject : null);
  const [session] = useState(() => useProjectStore.getState().documentSessionId);
  const hubOpen = useProjectStore(state => projectManaged && state.isHubOpen);
  const projectSaving = useProjectStore(state => projectManaged && state.isSaving);
  const projectSaveError = useProjectStore(state => projectManaged ? state.saveError : null);
  const projectSaveSuccess = useProjectStore(state => projectManaged && state.saveSuccessFeedback);
  const projectName = useProjectStore(state => state.projectName);
  const hubNav = useProjectStore(state => state.hubNav);
  const [initial] = useState(() => projectInitial ? { design: projectInitial.design, warning: '' } : initialInput ? { design: { version: 1 as const, name: 'Cookie cutter', points: [], settings: { ...DEFAULT_SETTINGS }, curvature: DEFAULT_CURVATURE }, warning: '' } : initialDraft());
  const [designHistory, changeHistory] = useReducer(cutterHistoryReducer, initial.design, createCutterHistory);
  const { present: design, past: history, future: redoHistory } = designHistory;
  const setDesign = (update: CutterDesign | ((current: CutterDesign) => CutterDesign), record = true) => changeHistory({ type: 'edit', update, record });
  const part = design.details?.mode ?? 'outline';
  const stamping = part !== 'outline';
  const strokeCount = design.details?.paths.length ?? 0;
  const needsStroke = stamping && !strokeCount;
  const [error, setError] = useState(initial.warning), [notice, setNotice] = useState('');
  const currentError = error || projectSaveError;
  const [image, setImage] = useState<CutterImage | null>(projectInitial?.images.image || null), [original, setOriginal] = useState<CutterImage | null>(projectInitial?.images.original || null);
  const [sourceName, setSourceName] = useState(projectInitial?.sourceName || '');
  const [mode, setMode] = useState<TraceMode>(projectInitial?.editor.mode || 'auto'), [threshold, setThreshold] = useState(projectInitial?.editor.threshold ?? 128), [tolerance, setTolerance] = useState(projectInitial?.editor.tolerance ?? 3);
  const [raw, setRaw] = useState<Point[] | null>(projectInitial?.editor.raw || null);
  const [editDetails, setEditDetails] = useState(projectInitial?.editor.editDetails || false), [drawingImage, setDrawingImage] = useState<CutterImage | null>(projectInitial?.images.drawing || null);
  const editingStrokes = editDetails && design.points.length >= 3;
  const [detailThreshold, setDetailThreshold] = useState(projectInitial?.editor.detailThreshold ?? 160), [minimumLength, setMinimumLength] = useState(projectInitial?.editor.minimumLength ?? 8);
  const [busy, setBusy] = useState(''), [saved, setSaved] = useState<{ key: string; message: string } | null>(null), [preview, setPreview] = useState(projectInitial?.editor.preview || false);
  const [editingGesture, setEditingGesture] = useState(false);
  const [result, setResult] = useState<{ key: string; mesh?: CutterMesh; error?: string } | null>(null);
  const [localSaveMenuOpen, setSaveMenuOpen] = useState(false);
  const saveMenuOpen = localSaveMenuOpen || hubOpen;
  const closeSaveMenu = () => { setSaveMenuOpen(false); if (projectManaged) useProjectStore.getState().closeHub(); };
  const [editorToolbar, setEditorToolbar] = useState<HTMLDivElement | null>(null);
  const slicers = useProjectStore(state => state.slicers);
  const selectedSlicer = useProjectStore(state => state.selectedSlicerId);
  const setSelectedSlicer = useProjectStore(state => state.setSelectedSlicer);
  const fileInput = useRef<HTMLInputElement>(null), designInput = useRef<HTMLInputElement>(null), panel = useRef<HTMLDivElement>(null), sourcePreview = useRef<HTMLImageElement>(null);
  const alive = useRef(true), request = useRef(0), controller = useRef<AbortController | null>(null);
  const close = useEffectEvent(onClose), dispose = useEffectEvent(() => { alive.current = false; request.current++; controller.current?.abort(); });
  const saveMenuIsOpen = useEffectEvent(() => saveMenuOpen);
  const openSaveMenu = () => {
    if (projectManaged) useProjectStore.getState().openHub('save_project');
    else setSaveMenuOpen(true);
    setError(''); setNotice('');
  };
  const shapeKey = JSON.stringify({ points: design.points, settings: design.settings, details: design.details, curvature: design.curvature, cornerPoints: design.cornerPoints });
  const draftKey = JSON.stringify(design);
  const designError = useMemo(() => { try { validateOutline(design.points); validateSettings(design.settings); if (!needsStroke) validateDetails(design.details); validateCurvature(design.curvature, design.cornerPoints, design.points.length); return ''; } catch (e) { return message(e); } }, [shapeKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const validation = designError || (needsStroke ? 'Draw or trace a detail to preview your stamp.' : '');
  const mesh = !validation && result?.key === shapeKey ? result.mesh : undefined;
  const canPreview = Boolean(mesh);
  const viewingPreview = preview && canPreview;
  const navigationBlocked = busy || projectSaving ? 'Wait for the cookie cutter operation to finish.'
    : editingGesture ? 'Finish the current cutter stroke before navigating.' : '';
  const leaveFromKeyboard = useEffectEvent(() => { if (!navigationBlocked) close(); });
  const show = useCallback((view: 'editor' | 'preview' | 'outline' | 'details') => {
    setPreview(view === 'preview');
    if (view === 'outline' || view === 'details') setEditDetails(view === 'details');
  }, []);
  useLayoutEffect(() => {
    onNavigationChange?.({ preview, details: editDetails, canPreview, blocked: navigationBlocked, show });
    return () => onNavigationChange?.(null);
  }, [onNavigationChange, preview, editDetails, canPreview, navigationBlocked, show]);
  useProjectNavigationGuard(async () => {
    if (navigationBlocked) throw new Error(navigationBlocked);
    // The layout effect below synchronizes the full editable project. Stage
    // changes keep this component mounted so its local Undo/Redo stays local.
  }, navigationBlocked, projectManaged && active);
  const geometryError = result?.key === shapeKey ? result.error : '';
  const fitted = adjustmentSummary(mesh?.adjustments);
  const drawingBounds = bounds(design.points), drawingSpan = Math.max(drawingBounds.maxX - drawingBounds.minX, drawingBounds.maxY - drawingBounds.minY);
  const detailPixelWidth = (design.details?.width || 0.8) * (Number.isFinite(drawingSpan) ? drawingSpan : 840) / (Number.isFinite(design.settings.size) && design.settings.size > 0 ? design.settings.size : DEFAULT_SETTINGS.size);
  const checkpoint = () => changeHistory({ type: 'checkpoint' });
  const replacePoints = (points: Point[], corners?: number[]) => setDesign(current => ({ ...current, points, ...(corners ? { cornerPoints: corners } : {}) }), false);
  const applyPoints = (points: Point[]) => { checkpoint(); replacePoints(points, []); setError(''); };
  const updateDetails = (patch: Partial<CutterDetails>, record = true) => setDesign(current => ({ ...current, details: { ...DEFAULT_DETAILS, ...current.details, ...patch } }), record);
  const stepHistory = (type: 'undo' | 'redo') => {
    const target = (type === 'undo' ? history : redoHistory).at(-1);
    if (!target) return;
    if ((target.details?.mode ?? 'outline') !== part) {
      setEditDetails(!!target.details && target.details.mode !== 'outline');
    }
    if (!target.points.length || (target.details && target.details.mode !== 'outline' && !target.details.paths.length)) {
      setPreview(false);
    }
    setError(''); setNotice('');
    changeHistory({ type });
  };
  const canUndo = history.length > 0 && !navigationBlocked;
  const canRedo = redoHistory.length > 0 && !navigationBlocked;
  useViewportEdits({
    undo: canUndo ? () => stepHistory('undo') : undefined,
    redo: canRedo ? () => stepHistory('redo') : undefined,
  }, active && !saveMenuOpen);
  const choosePart = (next: CutterDetails['mode']) => {
    if (part !== next) updateDetails({ mode: next });
    setEditDetails(next !== 'outline');
    if (next !== 'outline' && !strokeCount) setPreview(false);
    setError(''); setNotice('');
  };
  const replaceDetails = (paths: DetailPath[]) => {
    updateDetails({ paths, mode: stamping ? part : 'stamp' }, false);
    setError(''); setNotice('');
  };
  // Clear the previous artwork but keep the user's print choice and dimensions.
  const blankDetails = (current: CutterDesign) => current.details && { ...current.details, paths: [] };
  const prompt = projectInitial?.prompt || (initialInput?.kind === 'prompt' ? initialInput.prompt : '');
  const preparedInput = !!initialInput || !!projectInitial?.images.original;
  const simplificationSource = resolveSimplificationSource(raw, design.points);
  useLayoutEffect(() => {
    if (!projectManaged || useProjectStore.getState().documentSessionId !== session) return;
    const project: CutterProject = { schema_version: 1, design, sourceName, prompt,
      editor: { mode, threshold, tolerance, detailThreshold, minimumLength, editDetails, preview, raw },
      images: { ...(original ? { original } : {}), ...(image ? { image } : {}), ...(drawingImage ? { drawing: drawingImage } : {}) } };
    useProjectStore.getState().updateCutterProject(project);
  }, [projectManaged, session, design, sourceName, prompt, mode, threshold, tolerance, detailThreshold, minimumLength, editDetails, preview, raw, original, image, drawingImage]);
  const saveProject = async (saveAs = false) => {
    if (busy || projectSaving) return;
    setError(''); setNotice('');
    if (await useProjectStore.getState().saveProject(saveAs)) setNotice('Project saved.');
    else setError(useProjectStore.getState().saveError || 'Project save cancelled.');
  };
  const saveFromKeyboard = useEffectEvent((saveAs: boolean) => { if (projectManaged) void saveProject(saveAs); else setSaveMenuOpen(true); });

  useEffect(() => {
    if (!active) return;
    alive.current = true;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    const keys = (event: KeyboardEvent) => {
      if (projectManaged && useProjectStore.getState().isCloseGuardOpen) return;
      if (projectManaged && useProjectExplorer.getState().open) return;
      if (saveMenuIsOpen()) return;
      if (panel.current?.querySelector('.settings-tip-trigger[aria-expanded="true"]') &&
          (event.key === 'Escape' || event.key === 'Tab')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); event.stopPropagation(); saveFromKeyboard(event.shiftKey); return; }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); leaveFromKeyboard(); return; }
      if (event.key !== 'Tab' || projectManaged) return;
      const nodes = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),summary,[tabindex="0"]') || []).filter(node => node.getClientRects().length);
      const first = nodes[0], last = nodes[nodes.length - 1]; if (!first) return;
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel.current)) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', keys, true);
    return () => { dispose(); document.removeEventListener('keydown', keys, true); previous?.focus(); };
  }, [projectManaged, active]);
  useEffect(() => {
    if (!image) return;
    const url = URL.createObjectURL(image.blob); if (sourcePreview.current) sourcePreview.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [image]);
  useEffect(() => {
    if (validation) return;
    const timer = setTimeout(() => {
      try { localStorage.setItem(DRAFT_KEY, draftKey); setSaved({ key: draftKey, message: 'Draft saved on this device' }); }
      catch { setSaved({ key: draftKey, message: 'Draft could not be saved. Export the design to keep it.' }); }
    }, 350); return () => clearTimeout(timer);
  }, [draftKey, validation]);
  useEffect(() => {
    if (validation) return;
    let worker: Worker | undefined, deadline: ReturnType<typeof setTimeout> | undefined, disposed = false;
    const timer = setTimeout(() => {
      try {
        worker = new Worker(new URL('./cutter.worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = (event: MessageEvent<{ mesh?: CutterMesh; error?: string }>) => {
          if (disposed) return;
          clearTimeout(deadline); worker?.terminate(); setResult({ key: shapeKey, ...event.data });
        };
        worker.onerror = () => { if (disposed) return; clearTimeout(deadline); worker?.terminate(); setResult({ key: shapeKey, error: 'The geometry worker could not start. Reopen this tool to retry.' }); };
        worker.postMessage({ points: design.points, settings: design.settings, details: design.details, curvature: design.curvature, cornerPoints: design.cornerPoints });
        deadline = setTimeout(() => { worker?.terminate(); setResult({ key: shapeKey, error: 'This outline took too long. Simplify it and try again.' }); }, 30_000);
      } catch (e) { worker?.terminate(); setResult({ key: shapeKey, error: message(e) }); }
    }, 300);
    return () => { disposed = true; clearTimeout(timer); clearTimeout(deadline); worker?.terminate(); };
  }, [shapeKey, validation]); // eslint-disable-line react-hooks/exhaustive-deps


  const traceImage = (input: CutterImage, selectedMode = mode) => {
    const traced = traceMask(input.pixels.data, input.width, input.height, selectedMode, threshold);
    const points = prepareOutline(traced.points, tolerance); setRaw(traced.points); checkpoint(); setDesign(current => ({ ...current, points, details: blankDetails(current), curvature: DEFAULT_CURVATURE, cornerPoints: [] })); setPreview(false); setEditDetails(stamping); setError('');
    setNotice(traced.discarded ? `Kept the largest silhouette; ignored ${traced.discarded} separate shape${traced.discarded === 1 ? '' : 's'}. Interior holes are filled.` : 'Review the outline before exporting. Interior holes are filled.');
  };
  const acceptImage = (decoded: CutterImage, name: string) => {
    setOriginal(decoded); setImage(decoded); setDrawingImage(null); setEditDetails(stamping); setRaw(null); setSourceName(name); setMode('auto');
    setDesign(current => ({ ...current, name: name.replace(/\.[^.]+$/, '').slice(0, 80) || 'Cookie cutter', points: [], details: blankDetails(current), curvature: DEFAULT_CURVATURE, cornerPoints: [] })); changeHistory({ type: 'clear' });
    try {
      const traced = traceMask(decoded.pixels.data, decoded.width, decoded.height, 'auto', threshold);
      const points = prepareOutline(traced.points, tolerance); setRaw(traced.points); replacePoints(points);
      setNotice(traced.discarded ? `Kept the largest silhouette; ignored ${traced.discarded} separate shapes.` : 'Review the outline, then open the 3D preview.');
    } catch (reason) {
      setNotice('');
      setError(`${message(reason)} Try a solid outline on a plain background, or choose another picture.`);
    }
    setPreview(false);
  };
  const loadImage = async (file: File) => {
    if (busy) return;
    const id = ++request.current; setBusy('Reading image'); setError('');
    try {
      const decoded = await decodeCutterImage(file); if (!alive.current || request.current !== id) return;
      // Loading a replacement never leaves an old, unrelated cutter export enabled.
      acceptImage(decoded, file.name);
    } catch (e) { if (alive.current && request.current === id) setError(message(e)); }
    finally { if (alive.current && request.current === id) setBusy(''); }
  };
  const generatePrompt = async (input: Extract<CutterInput, { kind: 'prompt' }>) => {
    if (busy) return;
    const id = ++request.current, active = new AbortController(); controller.current?.abort(); controller.current = active;
    setBusy('Generating cutter image'); setError(''); setNotice('');
    try {
      const file = await generateCutterImage(input, active.signal), decoded = await decodeCutterImage(file);
      if (!alive.current || request.current !== id || active.signal.aborted) return;
      acceptImage(decoded, file.name); setDesign(current => ({ ...current, name: input.prompt.trim().slice(0, 80) }), false);
    } catch (e) { if (alive.current && request.current === id && !active.signal.aborted) setError(message(e)); }
    finally { if (alive.current && request.current === id) setBusy(''); }
  };
  const beginInput = useEffectEvent((input: CutterInput) => { if (input.kind === 'image') void loadImage(input.file); else void generatePrompt(input); });
  useEffect(() => {
    if (!initialInput || projectInitial) return;
    let disposed = false;
    // Strict Mode replays effect setup/cleanup. Delay admission so its discarded setup never submits a model job.
    queueMicrotask(() => { if (!disposed) beginInput(initialInput); });
    return () => { disposed = true; };
  }, [initialInput, projectInitial]);
  const extract = async () => {
    if (!original || busy) return; const id = ++request.current;
    controller.current?.abort(); const active = new AbortController(); controller.current = active; setBusy('Extracting subject with AI'); setError(''); setNotice('');
    try {
      const decoded = await extractCutterSubject(original.blob, active.signal); if (!alive.current || request.current !== id) return;
      traceImage(decoded, 'alpha'); setImage(decoded); setDrawingImage(null); setMode('alpha'); setNotice('AI subject extracted. Review and simplify the outline before export.');
    } catch (e) { if (alive.current && !active.signal.aborted) setError(message(e)); }
    finally { if (alive.current && request.current === id) setBusy(''); }
  };
  const prepareDetails = async (ai: boolean) => {
    const source = ai ? original : drawingImage || image;
    if (!source || busy) return;
    const id = ++request.current, active = new AbortController(); controller.current?.abort(); controller.current = active;
    setBusy(ai ? 'Preparing cookie details' : 'Tracing impression lines'); setError(''); setNotice('');
    try {
      const prepared = await prepareCutterDrawing(source.blob, ai, active.signal, detailThreshold, minimumLength, prompt);
      if (!alive.current || request.current !== id || active.signal.aborted) return;
      checkpoint(); setDesign(current => ({ ...current, points: prepared.points, curvature: DEFAULT_CURVATURE, cornerPoints: prepared.corners, details: { ...DEFAULT_DETAILS, ...current.details, mode: stamping ? part : 'stamp', paths: prepared.paths } }));
      setImage(prepared.image); setDrawingImage(prepared.image); setRaw(prepared.points.length >= 3 ? prepared.points : null); setEditDetails(true); setPreview(false);
      setNotice(`${prepared.paths.length} clean impression strokes${prepared.direct ? ' traced directly from your image' : ''}. Check the 3D preview.${prepared.discarded ? ` Omitted ${prepared.discarded} excess strokes.` : ''}`);
    } catch (e) { if (alive.current && request.current === id && !active.signal.aborted) setError(message(e)); }
    finally { if (alive.current && request.current === id) setBusy(''); }
  };
  const loadDesign = async (file: File) => {
    if (busy) return; const id = ++request.current; setBusy('Opening design'); setError('');
    try {
      if (file.size > 100_000) throw new Error('This cutter design is too large.');
      const next = parseDesign(await file.text()); if (!alive.current || request.current !== id) return;
      setDesign(next); changeHistory({ type: 'clear' }); setRaw(next.points.length >= 3 ? next.points : null); setImage(null); setOriginal(null); setDrawingImage(null); setSourceName(''); setNotice('Cutter design opened.'); setEditDetails(!!next.details && next.details.mode !== 'outline'); setPreview(false);
    } catch (e) { if (alive.current && request.current === id) setError(message(e)); }
    finally { if (alive.current && request.current === id) setBusy(''); }
  };
  const exportFile = async (kind: CutterExportKind, artwork?: Parameters<typeof cricutSvg>[0]) => {
    if (busy || validation || (!mesh && kind !== 'json' && kind !== 'svg' && kind !== 'cricut')) return;
    setBusy(kind === 'slicer' ? 'Sending to slicer' : 'Saving cutter'); setError(''); setNotice('');
    controller.current?.abort(); const active = new AbortController(); controller.current = active;
    const snapshot = projectManaged ? { ...design, name: projectName } : design;
    try {
      let path: string | null;
      const exportName = snapshot.details?.mode === 'stamp' ? `${snapshot.name}-stamp` : snapshot.name;
      if (kind === 'stl') path = await saveCutterBlob(cutterStlBlob(mesh!), exportName, 'stl');
      else if (kind === 'cricut') {
        if (!artwork) throw new Error('Review the cut preview before saving.');
        const suffix = artwork.layers.length > 1 ? '-cricut-details' : '-cricut';
        const stem = snapshot.name.slice(0, 75 - suffix.length) + suffix;
        path = await saveCutterBlob(new Blob([cricutSvg(artwork)], { type: 'image/svg+xml' }), stem, 'svg');
      }
      else if (kind === 'svg') path = await saveCutterBlob(new Blob([outlineSvg(snapshot)], { type: 'image/svg+xml' }), snapshot.name, 'svg');
      else if (kind === 'json') path = await saveCutterBlob(new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' }), snapshot.name, 'json');
      else if (kind === '3mf') path = await exportCutter3mf(mesh!, exportName, active.signal);
      else { const slicer = slicers.find(s => s.id === selectedSlicer); if (!slicer) throw new Error('Choose an installed slicer.'); path = await sendCutterToSlicer(mesh!, exportName, slicer, active.signal); }
      if (alive.current && path) setNotice(kind === 'slicer' ? `Opened cutter in ${slicers.find(s => s.id === selectedSlicer)?.name}.` : `Saved ${path}`);
    } catch (e) { if (alive.current && !active.signal.aborted) setError(message(e)); }
    finally { if (alive.current) setBusy(''); }
  };
  const reset = (kind: 'heart' | 'star' | 'circle') => { if (busy) return; checkpoint(); setDesign(current => ({ ...current, points: sampleOutline(kind), details: blankDetails(current), curvature: kind === 'star' ? 0 : DEFAULT_CURVATURE, cornerPoints: [] })); setRaw(null); setImage(null); setOriginal(null); setDrawingImage(null); setEditDetails(stamping); setSourceName(''); setError(''); setNotice(''); setPreview(false); };
  const draftStatus = validation ? 'A valid outline and dimensions are needed to save a draft. The last saved design is retained.' : saved?.key === draftKey ? saved.message : 'Saving draft…';
  return <><div className={`cookie-cutter-workspace${projectManaged ? ' is-project-managed' : ''}`} ref={panel} role={projectManaged ? 'region' : 'dialog'} aria-modal={!projectManaged && !saveMenuOpen ? true : undefined} aria-hidden={saveMenuOpen || !active || undefined} inert={saveMenuOpen || !active} aria-label="Cookie cutter" tabIndex={-1}
    onPointerDownCapture={event => { if ((event.target as Element).closest('.cutter-outline svg')) setEditingGesture(true); }}
    onPointerUpCapture={() => setEditingGesture(false)} onPointerCancel={() => setEditingGesture(false)} onLostPointerCapture={() => setEditingGesture(false)}
    onDragOver={event => { event.preventDefault(); event.stopPropagation(); }}
    onDrop={event => { event.preventDefault(); event.stopPropagation(); if (busy) return; const files = Array.from(event.dataTransfer.files); if (files.length !== 1) { setError('Drop one image or cutter design at a time.'); return; } if (files[0].name.toLowerCase().endsWith('.json')) void loadDesign(files[0]); else void loadImage(files[0]); }}
    onPaste={event => { const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/')); if (files.length) { event.preventDefault(); if (files.length === 1) void loadImage(files[0]); else setError('Paste one image at a time.'); } }}>
    <nav className={`cutter-navbar${projectManaged ? ' project-workflow-toolbar' : ''}`} aria-label="Cookie cutter navigation" style={generationLayout.toolbar}>
      {projectManaged && <ProjectExplorerToggle />}
      {projectManaged && <span className="cutter-history-divider" aria-hidden="true" />}
      <div className="cutter-tabs" role="group" aria-label="Cutter view">
        <button className="btn btn-ghost" type="button" aria-pressed={!viewingPreview} onClick={() => setPreview(false)}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M4 20l5-1L21 7l-4-4L5 15zM14 6l4 4"/></svg>Edit
        </button>
        <button className="btn btn-ghost" type="button" aria-pressed={viewingPreview} disabled={!mesh} onClick={() => setPreview(true)}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10"/></svg>3D preview
        </button>
      </div>
      <span className="cutter-experimental-badge">EXPERIMENTAL</span>
      {projectManaged && <span className="cutter-project-title" title={projectName}>{projectName}</span>}
      <div className="cutter-save-button liquid-glass-btn-primary"><button type="button" disabled={!!busy || !!projectSaving} onClick={projectManaged ? () => void saveProject() : openSaveMenu} aria-label={projectManaged ? 'Save project' : 'Save cutter design'} title="Save (Ctrl+S)"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg><span>{projectManaged ? 'Save project' : 'Save design'}</span></button><button type="button" onClick={openSaveMenu} aria-label="Save & Export" aria-haspopup="dialog" aria-expanded={saveMenuOpen} title="Save & Export"><svg aria-hidden="true" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="6 9 12 15 18 9"/></svg></button></div>
    </nav>
    <input type="file" accept="image/png,image/jpeg,image/webp,image/bmp" ref={fileInput} hidden onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void loadImage(file); }} />
    <input type="file" accept=".json,application/json" ref={designInput} hidden onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void loadDesign(file); }} />
    <div className="cutter-body">
      <main className="cutter-main">
        <div className="cutter-toolbar" role="toolbar" aria-label="Cookie cutter editing tools">
          <div className="cutter-history-controls">
            <button type="button" className="btn-icon cutter-history-button" aria-label="Undo outline" data-tooltip="Undo (Ctrl+Z)" disabled={!canUndo} onClick={() => stepHistory('undo')}><span aria-hidden="true">←</span></button>
            <button type="button" className="btn-icon cutter-history-button" aria-label="Redo outline" data-tooltip="Redo (Ctrl+Y)" disabled={!canRedo} onClick={() => stepHistory('redo')}><span aria-hidden="true">→</span></button>
            {!preview && <span className="cutter-history-divider" aria-hidden="true" />}
          </div>
          {!viewingPreview && (stamping || editingStrokes) && <div className="cutter-tabs" role="group" aria-label="Edit layer">
            <button type="button" className="btn btn-ghost" aria-pressed={!editingStrokes} onClick={() => setEditDetails(false)}>Edit outline</button>
            <button type="button" className="btn btn-ghost" aria-pressed={editingStrokes} disabled={!!busy || !design.points.length} onClick={() => setEditDetails(true)}>Edit details</button>
          </div>}
          <div className="cutter-editor-tools" ref={setEditorToolbar} />
        </div>
        <div className="cutter-viewport-stage">
        <div className="cutter-message cutter-status" aria-live="polite">
          <span className="cutter-message-label">Status</span>
          {busy || projectSaving ? <span>{busy || 'Saving project'}…</span> : currentError ? <span role="alert">{currentError}</span> : projectSaveSuccess ? <span>Project saved.</span> : needsStroke && !designError ? <span>{validation}</span> : validation && design.points.length ? <span role="alert">{validation}</span> : geometryError ? <span role="alert">{geometryError}</span> : !validation && !mesh ? <span>Building cutter…</span> : fitted ? <span>Ready to export: {fitted}. Amber shows fitted features; your drawing is retained.</span> : notice ? <span>{notice}</span> : mesh ? <span>{part === 'stamp' ? 'Stamp' : stamping ? 'Cutter with stamp' : 'Simple cutter'} · {mesh.dimensions.map(v => v.toFixed(1)).join(' × ')} mm</span> : <span>Drop an image or try a shape.</span>}
        </div>
        {preview && mesh ? <>{active && <CutterPreview mesh={mesh} stamping={stamping} />}<div className="cutter-message cutter-tutorial" role="note"><span className="cutter-message-label">Tip</span><span>Drag to rotate · Scroll to zoom · {part === 'stamp' ? 'Backing' : 'Grip rim'} sits on the print bed</span></div></>
          : editingStrokes ? <DetailEditor adjustments={mesh?.adjustments} toolbarTarget={editorToolbar} outline={design.points} paths={design.details?.paths || []} width={detailPixelWidth} curvature={design.curvature} cornerPoints={design.cornerPoints} onChange={replaceDetails} onCheckpoint={checkpoint} disabled={!!busy} />
          : <OutlineEditor adjustments={mesh?.adjustments} toolbarTarget={editorToolbar} points={design.points} curvature={design.curvature} cornerPoints={design.cornerPoints} onChange={replacePoints} onCheckpoint={checkpoint} disabled={!!busy} />}
        </div>
      </main>
      <aside className="cutter-settings" aria-label="Cookie cutter settings">
        <CutterStylePicker part={part} disabled={!!busy} onSelect={choosePart} />
        <section><h3>{preparedInput || image ? 'Source image' : 'Start with a shape'}</h3><div className="cutter-actions"><button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => fileInput.current?.click()}>{image ? 'Replace image' : 'Choose image'}</button><button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => designInput.current?.click()}>Open design</button></div>
          {initialInput?.kind === 'prompt' && <><p className="cutter-help">From prompt: {initialInput.prompt}</p><button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => void generatePrompt(initialInput)}>Generate again</button></>}
          {image && <div className="cutter-source"><img ref={sourcePreview} alt="Current tracing reference" /><span>{sourceName || 'Current image'}</span></div>}
          {original && <details className="cutter-image-options">
            <summary>Photo tools</summary>
            <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => void extract()}>Extract subject with AI</button>
            <p className="cutter-help">Replaces the outline and clears any detail lines.</p>
          </details>}
          <div className="cutter-samples">{(['heart', 'star', 'circle'] as const).map(kind => <button key={kind} type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => reset(kind)}>{kind[0].toUpperCase() + kind.slice(1)}</button>)}</div>
        </section>
        {stamping && design.details && <section>
          <h3>Stamp details <span>{strokeCount} {strokeCount === 1 ? 'line' : 'lines'}</span></h3>
          {image && <>
            <div className="cutter-actions">
              <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => void prepareDetails(false)}>Trace drawing</button>
              <button type="button" className="btn btn-ghost" disabled={!original || !!busy} onClick={() => void prepareDetails(true)}>Prepare with AI</button>
            </div>
            <p className="cutter-help">Trace black lines on white, or prepare a photo with AI. Both replace the outline and details.</p>
            <details><summary>Tracing settings</summary>
              <label className="cutter-field">Drawing threshold<NumericDraftInput ariaLabel="Drawing threshold" min={40} max={220} step={1} value={detailThreshold} disabled={!!busy} onChangeValue={setDetailThreshold} /></label>
              <label className="cutter-field">Minimum detail length (pixels)<NumericDraftInput ariaLabel="Minimum detail length" min={3} max={40} step={1} value={minimumLength} disabled={!!busy} onChangeValue={setMinimumLength} /></label>
            </details>
          </>}
          {!image && !strokeCount && <p className="cutter-help">{design.points.length ? 'Use Draw detail to add lines inside the gold outline.' : 'Choose an image to trace, or pick a shape and draw inside it.'}</p>}
          <label className="cutter-field">Detail width (mm)<NumericDraftInput ariaLabel="Detail width" min={0.6} max={2} step={0.1} value={design.details.width} disabled={!!busy} onCheckpoint={checkpoint} onChangeValue={width => updateDetails({ width }, false)} /></label>
          {design.details.mode === 'combined' && <label className="cutter-field">Impression setback (mm)<NumericDraftInput ariaLabel="Impression setback" min={0.5} max={4} step={0.1} value={design.details.setback} disabled={!!busy} onCheckpoint={checkpoint} onChangeValue={setback => updateDetails({ setback }, false)} /></label>}
          {design.details.mode === 'stamp' && <label className="cutter-field">Stamp relief (mm)<NumericDraftInput ariaLabel="Stamp relief" min={1} max={6} step={0.1} value={design.details.relief} disabled={!!busy} onCheckpoint={checkpoint} onChangeValue={relief => updateDetails({ relief }, false)} /></label>}
          <p className="cutter-help">{part === 'stamp' ? 'For a matching cutter, export the stamp first, then choose Simple cutter. Your lines stay saved.' : 'The setback keeps the detail lines below the cutting edge.'}</p>
        </section>}
        <section><h3>Dimensions <span>mm</span></h3>
          {(Object.keys(LABELS) as (keyof CutterSettings)[]).filter(key => part !== 'stamp' || key === 'size').map(key => <label className="cutter-field" key={key}>{LABELS[key]}<NumericDraftInput ariaLabel={LABELS[key]} min={SETTING_LIMITS[key][0]} max={SETTING_LIMITS[key][1]} step={key === 'size' || key === 'height' ? 1 : 0.1} value={design.settings[key]} disabled={!!busy}
            onCheckpoint={checkpoint} onChangeValue={value => setDesign(current => ({ ...current, settings: { ...current.settings, [key]: value } }), false)} /></label>)}
          <p className="cutter-help">{part === 'stamp' ? 'The stamp fits 0.6 mm inside the cookie outline.' : 'Cookie size sets the longest side. The grip adds width outside the cookie.'}</p>
        </section>
        <section><details><summary>Curves</summary>
          <label className="cutter-range">Curve smoothing <output>{Math.round((design.curvature || 0) * 100)}%</output><input aria-label="Curve smoothing" type="range" min="0" max="1" step="0.05" value={design.curvature || 0} disabled={!!busy} onPointerDown={checkpoint} onChange={event => setDesign(current => ({ ...current, curvature: Number(event.target.value) }), false)} onKeyDown={checkpoint} /></label>
          <div className="cutter-actions"><button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => setDesign(current => ({ ...current, curvature: DEFAULT_CURVATURE }))}>Smooth curves</button><button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => setDesign(current => ({ ...current, curvature: 0 }))}>Straight lines</button></div>
          <p className="cutter-help">Smoothing affects both the outline and details. Select a point to keep a sharp corner.</p>
        </details></section>
        {(image || simplificationSource) && <section><details><summary>Outline tracing</summary><label className="cutter-field">Trace mode<select aria-label="Trace mode" value={mode} disabled={!image || !!busy} onChange={event => setMode(event.target.value as TraceMode)}><option value="auto">Automatic</option><option value="alpha">Transparency</option><option value="dark">Dark on light</option><option value="light">Light on dark</option></select></label>
          <label className="cutter-range">Threshold <output>{threshold}</output><input aria-label="Threshold" type="range" min="1" max="254" value={threshold} disabled={!image || !!busy} onChange={event => setThreshold(Number(event.target.value))} /></label>
          <label className="cutter-range">Simplification <output>{tolerance.toFixed(1)}</output><input aria-label="Simplification" type="range" min="0.5" max="20" step="0.5" value={tolerance} disabled={!simplificationSource || !!busy} onChange={event => setTolerance(Number(event.target.value))} /></label>
          <div className="cutter-actions"><button type="button" className="btn btn-ghost" disabled={!image || !!busy} onClick={() => { try { if (image) traceImage(image); } catch (e) { setError(message(e)); } }}>Trace outline</button>
            <button type="button" className="btn btn-ghost" disabled={!simplificationSource || !!busy} onClick={() => { try { if (!simplificationSource) return; if (!raw) setRaw(simplificationSource); applyPoints(prepareOutline(simplificationSource, tolerance)); } catch (e) { setError(message(e)); } }}>Apply simplification</button></div>
          {original && image !== original && <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => { setImage(original); setDrawingImage(null); setMode('auto'); setNotice('Original image selected. Trace it to replace the outline.'); }}>Use original image</button>}
          <p className="cutter-help">Trace outline keeps one silhouette and clears detail lines. Simplifying replaces point edits.</p>
        </details></section>}
      </aside>
    </div>
  </div>{saveMenuOpen && <CutterSaveExport design={design} projectManaged={projectManaged} initialSaveAs={hubOpen && hubNav === 'save_project_as'} initialExport={hubOpen ? hubNav === 'send_to_slicer' ? 'slicer' : hubNav === 'stl' || hubNav === '3mf' ? hubNav : undefined : undefined} onSaveProject={saveAs => void saveProject(saveAs)} name={projectManaged ? projectName : design.name} onNameFocus={checkpoint} onNameChange={name => { if (projectManaged) useProjectStore.getState().setProjectName(name); setDesign(current => ({ ...current, name }), false); }} mesh={mesh} validDesign={!validation}
    designIssue={validation || geometryError || ''} busy={busy || (projectSaving ? 'Saving project' : '')} error={currentError || ''} notice={notice} draftStatus={draftStatus} slicers={slicers} selectedSlicer={selectedSlicer}
    onSelectSlicer={setSelectedSlicer} onExport={exportFile} onClose={closeSaveMenu} />}</>;
}
