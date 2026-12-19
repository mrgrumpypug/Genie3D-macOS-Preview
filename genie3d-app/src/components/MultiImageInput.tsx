import { companionWorkspace } from '../features/phone/workspaceDesktop';
import { useCompanionWorkspace } from '../features/phone/useCompanionWorkspace';
import { SubjectReviewTools, SubjectReviewStatus } from './SubjectReviewChrome';
import { GenerationHistoryRail } from './GenerationHistoryRail';
import { generationLayout } from './generationLayout';
import { FusionSettingsControls } from './FusionSettingsControls';
import { ProjectExplorerToggle } from './ProjectExplorer';
import type { PhotoInferenceSettings } from './FusionSettingsControls';
import { useGenerationSettings, generationParameters, PHOTO_SETTINGS } from './useGenerationSettings';
import type { GenerationParameters } from './useGenerationSettings';
import { useCallback, useEffect, useRef, useState } from 'react';
import { appendMultiImageFiles } from './multiImageFiles';
import {
  autoSelectSubject,
  createReviewPreview,
  reselectSubject,
  subjectReviewKey,
} from './multiImageSubjectSelection';
import type { ReviewPreview, SubjectReview } from './multiImageSubjectSelection';
import { LassoIcon, SparklesIcon, XIcon } from './icons/ToolIcons';
import { useDevStore } from '../store/useDevStore';
import { useProjectStore } from '../store/useProjectStore';
import { useMediaLibraryStore } from '../store/useMediaLibraryStore';
import { useProjectNavigationGuard } from '../store/useProjectExplorer';

export interface ReconstructionSelection { reconstructionId?: string; sources?: File[]; files: File[]; kind: 'photos'; views: string[]; settings: GenerationParameters & { seed?: number; fusion25?: boolean; image_settings?: PhotoInferenceSettings[] } }

function freshReview(source: File): SubjectReview {
  return { source, status: 'pending', reviewed: false };
}

export function MultiImageInput({ initialFiles, preparedSelection, onGenerate, busy, error, modelId }: {
  initialFiles: File[];
  preparedSelection?: ReconstructionSelection;
  onGenerate: (selection: ReconstructionSelection) => void | Promise<void>;
  busy: boolean;
  error?: string;
  modelId?: string;
}) {
  const generationSettings = useGenerationSettings(preparedSelection?.settings, PHOTO_SETTINGS);
  const legacyGeneration = useDevStore(state => state.legacyGeneration);
  const experimentalTools = useDevStore(state => state.experimentalTools);
  const [applyToAll, setApplyToAll] = useState(!preparedSelection?.settings.image_settings?.length);
  const [imageOverrides, setImageOverrides] = useState<Record<string, PhotoInferenceSettings>>(() => Object.fromEntries(
    (preparedSelection?.sources ?? initialFiles).flatMap((file, index) => {
      const value = preparedSelection?.settings.image_settings?.[index];
      return value ? [[subjectReviewKey(file), value]] : [];
    })));
  const [fusion25, setFusion25] = useState(preparedSelection?.settings.fusion25 ?? true);
  const [initialIntake] = useState(() => appendMultiImageFiles([], initialFiles, 20));
  const initialAcceptedFiles = initialIntake.files;
  const [files, setFiles] = useState(initialAcceptedFiles);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [originalPreviews, setOriginalPreviews] = useState<Array<ReviewPreview | undefined>>([]);
  const [reviews, setReviews] = useState<SubjectReview[]>(() => initialAcceptedFiles.map(source => {
    const index = preparedSelection?.sources?.findIndex(file => subjectReviewKey(file) === subjectReviewKey(source)) ?? -1;
    const selectedFile = useProjectStore.getState().photoReviews.find(item => item.source === source)?.selectedFile
      || (index >= 0 ? preparedSelection?.files[index] : undefined);
    return selectedFile ? { source, selectedFile, status: 'pending', reviewed: true } : freshReview(source);
  }));
  const reviewsRef = useRef(reviews);
  const manualSelectionPending = useRef(false);
  const [manualSelecting, setManualSelecting] = useState(false);
  useEffect(() => { useProjectStore.getState().setMultiFiles(files); }, [files]);
  const [inputError, setInputError] = useState(initialIntake.error);
  const [reselecting, setReselecting] = useState(false);
  const navigationBlocked = busy || manualSelecting || reselecting ? 'Finish or cancel the subject selection before navigating.' : '';
  useProjectNavigationGuard(async () => {
    if (busy || manualSelectionPending.current || reselecting) throw new Error('Finish or cancel the subject selection before navigating.');
  }, navigationBlocked);
  const lassoPointsRef = useRef<Array<[number, number]>>([]);
  const [lassoRevision, setLassoRevision] = useState(0);
  const selectionRunRef = useRef(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const displayImageRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    if (initialFiles.length > 0 && files.length === 0) {
      const intake = appendMultiImageFiles([], initialFiles, 20);
      setInputError(intake.error);
      if (intake.files.length > 0) {
        setFiles(intake.files);
      }
    }
  }, [initialFiles, files.length]);

  const updateReviews = useCallback((updater: (current: SubjectReview[]) => SubjectReview[]) => {
    const next = updater(reviewsRef.current);
    reviewsRef.current = next;
    setReviews(next);
  }, []);

  useEffect(() => {
    let disposed = false;
    let urls: string[] = [];
    void (async () => {
      const next: Array<ReviewPreview | undefined> = [];
      for (const file of files) {
        if (disposed) break;
        try {
          const preview = await createReviewPreview(file, false);
          urls.push(preview.url);
          next.push(preview);
          if (!disposed) setOriginalPreviews([...next]);
        } catch {
          next.push(undefined);
        }
      }
    })();
    return () => {
      disposed = true;
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [files]);

  useEffect(() => {
    const runId = ++selectionRunRef.current;
    const controller = new AbortController();
    const currentByKey = new Map(reviewsRef.current.map(review => [subjectReviewKey(review.source), review]));
    const nextKeys = new Set(files.map(subjectReviewKey));
    for (const review of reviewsRef.current) {
      if (!nextKeys.has(subjectReviewKey(review.source)) && review.selectedPreviewUrl) URL.revokeObjectURL(review.selectedPreviewUrl);
    }
    updateReviews(() => files.map(file => currentByKey.get(subjectReviewKey(file)) || freshReview(file)));

    void (async () => {
      for (let index = 0; index < files.length; index += 1) {
        if (controller.signal.aborted || selectionRunRef.current !== runId) return;
        const source = files[index];
        const existing = reviewsRef.current.find(review => subjectReviewKey(review.source) === subjectReviewKey(source));
        if (existing?.status === 'ready' && existing.selectedFile) continue;
        updateReviews(current => current.map(review => subjectReviewKey(review.source) === subjectReviewKey(source)
          ? { ...review, status: 'selecting', error: undefined, reviewed: false }
          : review));
        try {
          const selectedFile = existing?.selectedFile || await autoSelectSubject(source, controller.signal);
          const preview = await createReviewPreview(selectedFile, true);
          if (controller.signal.aborted || selectionRunRef.current !== runId) {
            URL.revokeObjectURL(preview.url);
            return;
          }
          await useProjectStore.getState().setPhotoSelection(source, selectedFile, false);
          updateReviews(current => current.map(review => {
            if (subjectReviewKey(review.source) !== subjectReviewKey(source)) return review;
            if (review.selectedPreviewUrl) URL.revokeObjectURL(review.selectedPreviewUrl);
            return { ...review, selectedFile, selectedPreviewUrl: preview.url, status: 'ready', error: undefined, reviewed: Boolean(existing?.reviewed) };
          }));
        } catch (selectionError) {
          if (controller.signal.aborted || selectionRunRef.current !== runId) return;
          updateReviews(current => current.map(review => subjectReviewKey(review.source) === subjectReviewKey(source)
            ? { ...review, status: 'error', error: selectionError instanceof Error ? selectionError.message : String(selectionError), reviewed: false }
            : review));
        }
      }
    })();

    return () => controller.abort();
  }, [files, updateReviews]);

  useEffect(() => () => {
    reviewsRef.current.forEach(review => {
      if (review.selectedPreviewUrl) URL.revokeObjectURL(review.selectedPreviewUrl);
    });
  }, []);

  const activeIndex = Math.min(selectedIndex, Math.max(0, files.length - 1));
  const activeReview = reviews[activeIndex];
  const activeOriginal = originalPreviews[activeIndex];
  const routeValid = files.length >= 2
    && files.length <= 20;
  const canGenerate = routeValid && reviews.length === files.length
    && reviews.every(review => review.status === 'ready' && Boolean(review.selectedFile));

  const drawCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    const image = displayImageRef.current;
    if (!canvas || !image) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const points = lassoPointsRef.current;
    if (!reselecting || points.length < 2) return;
    context.save();
    context.strokeStyle = '#60A5FA';
    context.lineWidth = Math.max(2, Math.min(canvas.width, canvas.height) / 180);
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.shadowColor = 'rgba(37,99,235,.9)';
    context.shadowBlur = 8;
    context.beginPath();
    context.moveTo(points[0][0], points[0][1]);
    points.slice(1).forEach(([x, y]) => context.lineTo(x, y));
    context.stroke();
    context.restore();
  }, [reselecting]);

  const displayUrl = reselecting
    ? activeOriginal?.url
    : activeReview?.selectedPreviewUrl || activeOriginal?.url;

  useEffect(() => {
    displayImageRef.current = null;
    const canvas = canvasRef.current;
    if (!displayUrl || !canvas) return;
    const image = new Image();
    image.onload = () => {
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      displayImageRef.current = image;
      drawCanvas();
    };
    image.src = displayUrl;
    return () => { image.onload = null; };
  }, [displayUrl, drawCanvas, lassoRevision]);

  const add = useCallback(async (incoming: File[]) => {
    const result = appendMultiImageFiles(files, incoming, 20);
    setInputError(result.error);
    try {
      await useMediaLibraryStore.getState().importFiles(result.files.filter(file => !files.includes(file)));
      setFiles(current => appendMultiImageFiles(current, result.files, 20).files);
    } catch (error) { setInputError(String(error)); }
  }, [files]);

  useEffect(() => {
    const handleLoadMedia = (e: Event) => {
      const customEvent = e as CustomEvent<{ files: File[] }>;
      if (customEvent.detail?.files?.length && !busy) {
        add(customEvent.detail.files);
      }
    };
    window.addEventListener('genie:load-media', handleLoadMedia);
    return () => window.removeEventListener('genie:load-media', handleLoadMedia);
  }, [busy, add]);

  const removeSelected = () => {
    lassoPointsRef.current = [];
    setLassoRevision(revision => revision + 1);
    setReselecting(false);
    setFiles(previous => previous.filter((_, index) => index !== activeIndex));
    setInputError('');
  };

  const retrySelection = async () => {
    if (manualSelectionPending.current) return;
    const source = files[activeIndex];
    if (!source) return;
    manualSelectionPending.current = true; setManualSelecting(true);
    const sourceKey = subjectReviewKey(source);
    updateReviews(current => current.map(review => subjectReviewKey(review.source) === sourceKey
      ? { ...review, status: 'selecting', error: undefined, reviewed: false }
      : review));
    try {
      const selectedFile = await autoSelectSubject(source, undefined, true);
      const preview = await createReviewPreview(selectedFile, true);
      if (!reviewsRef.current.some(review => subjectReviewKey(review.source) === sourceKey)) {
        URL.revokeObjectURL(preview.url);
        return;
      }
      await useProjectStore.getState().setPhotoSelection(source, selectedFile, true);
      updateReviews(current => current.map(review => {
        if (subjectReviewKey(review.source) !== sourceKey) return review;
        if (review.selectedPreviewUrl) URL.revokeObjectURL(review.selectedPreviewUrl);
        return { ...review, selectedFile, selectedPreviewUrl: preview.url, status: 'ready', error: undefined, reviewed: false };
      }));
    } catch (selectionError) {
      updateReviews(current => current.map(review => subjectReviewKey(review.source) === sourceKey
        ? { ...review, status: 'error', error: selectionError instanceof Error ? selectionError.message : String(selectionError) }
        : review));
    } finally { manualSelectionPending.current = false; setManualSelecting(false); }
  };

  const canvasPoint = (event: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    return [
      (event.clientX - rect.left) * canvas.width / rect.width,
      (event.clientY - rect.top) * canvas.height / rect.height,
    ];
  };

  const finishReselection = async (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (manualSelectionPending.current) return;
    if (!reselecting || !activeOriginal || !files[activeIndex]) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    const points = [...lassoPointsRef.current];
    if (points.length < 3) return;
    const scaleX = activeOriginal.sourceWidth / event.currentTarget.width;
    const scaleY = activeOriginal.sourceHeight / event.currentTarget.height;
    const polygon = points.map(([x, y]) => [Math.round(x * scaleX), Math.round(y * scaleY)] as [number, number]);
    const xs = polygon.map(point => point[0]);
    const ys = polygon.map(point => point[1]);
    const box: [number, number, number, number] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    const source = files[activeIndex];
    const sourceKey = subjectReviewKey(source);
    setReselecting(false);
    lassoPointsRef.current = [];
    setLassoRevision(revision => revision + 1);
    const previousReview = reviewsRef.current.find(review => subjectReviewKey(review.source) === sourceKey);
    manualSelectionPending.current = true; setManualSelecting(true);
    updateReviews(current => current.map(review => subjectReviewKey(review.source) === sourceKey
      ? { ...review, status: 'selecting', error: undefined, reviewed: false }
      : review));
    try {
      const selectedFile = await reselectSubject(source, polygon, box);
      const preview = await createReviewPreview(selectedFile, true);
      if (!reviewsRef.current.some(review => subjectReviewKey(review.source) === sourceKey)) {
        URL.revokeObjectURL(preview.url);
        return;
      }
      await useProjectStore.getState().setPhotoSelection(source, selectedFile, true);
      updateReviews(current => current.map(review => {
        if (subjectReviewKey(review.source) !== sourceKey) return review;
        if (review.selectedPreviewUrl) URL.revokeObjectURL(review.selectedPreviewUrl);
        return { ...review, selectedFile, selectedPreviewUrl: preview.url, status: 'ready', error: undefined, reviewed: false };
      }));
    } catch (selectionError) {
      updateReviews(current => current.map(review => subjectReviewKey(review.source) === sourceKey
        ? { ...review, status: previousReview?.selectedFile ? 'ready' : 'error', error: selectionError instanceof Error ? selectionError.message : String(selectionError), reviewed: false }
        : review));
    } finally { manualSelectionPending.current = false; setManualSelecting(false); }
  };

  const continueReview = async () => {
    if (!canGenerate) return;
    await onGenerate({
      reconstructionId: preparedSelection?.reconstructionId,
      sources: reviewsRef.current.map(review => review.source),
      files: reviewsRef.current.map(review => review.selectedFile as File),
      kind: 'photos',
      views: [],
      settings: { ...generationParameters(generationSettings), seed: preparedSelection?.settings.seed ?? 0,
        fusion25: !legacyGeneration || fusion25,
        image_settings: applyToAll ? [] : reviewsRef.current.map(review => imageOverrides[subjectReviewKey(review.source)] ?? { steps: generationSettings.genSettings.steps, guidance: generationSettings.genSettings.guidance }),
        bas_relief: false, mesh_upscale: false, model_id: modelId } as any,
    });
  };

  const statusMessage = activeReview?.error
    ? activeReview.error
    : activeReview?.status === 'selecting'
    ? 'Selecting the main subject…'
    : activeReview?.status === 'error'
      ? activeReview.error || 'Subject selection failed.'
      : reselecting
        ? 'Draw a loop around the subject you want, then release.'
          : activeReview?.status === 'ready'
          ? 'Object isolated. Review any thumbnail or generate when all photos are ready.'
          : files.length === 0
          ? 'No photos loaded. Add 2–20 photos to begin.'
          : 'Preparing subject selection…';

  const workspaceProject = useProjectStore(store => store.projectName);
  useCompanionWorkspace({
    screen: 'multi', priority: 10,
    authority: reviews,
    view: { project: workspaceProject, mode: 'Multi-view reconstruction', stage: 'Multi-view review', prompt: '',
      inputs: reviews.map((review, order) => ({ id: companionWorkspace.fileId(review.source), name: `${review.source.name} · ${review.status}`, order, selected: true, role: 'staged' as const,
        preview: companionWorkspace.preview(`${companionWorkspace.fileId(review.source)}:${review.selectedFile ? companionWorkspace.fileId(review.selectedFile) : 'original'}`, review.selectedFile || review.source) })),
      fields: [{ id: 'model', label: 'Model', value: 'Genie Fusion', readOnly: true },
        { id: 'octree', label: 'Octree resolution', value: generationSettings.genSettings.octree, min: 128, max: 512, step: 64 },
        { id: 'apply_all', label: 'Apply to all images', value: applyToAll },
        ...(applyToAll ? [{ id: 'steps', label: 'Inference steps', value: generationSettings.genSettings.steps, min: 10, max: 75, step: 1 },
          { id: 'guidance', label: 'Guidance scale', value: generationSettings.genSettings.guidance, min: 1, max: 10, step: 0.5 }]
          : reviews.flatMap((review, index) => { const values = imageOverrides[subjectReviewKey(review.source)] || generationSettings.genSettings; return [
            { id: `steps:${companionWorkspace.fileId(review.source)}`, label: `Image ${index + 1} inference steps`, value: values.steps, min: 10, max: 75, step: 1 },
            { id: `guidance:${companionWorkspace.fileId(review.source)}`, label: `Image ${index + 1} guidance scale`, value: values.guidance, min: 1, max: 10, step: 0.5 }]; })),
        { id: 'texture', label: 'Photo textures', value: generationSettings.generateTexture },
        ...(experimentalTools ? [{ id: 'cadfit', label: 'CADFit', value: generationSettings.cadfit }] : [])],
      actions: [{ id: 'generate', label: 'Generate 3D', enabled: !busy && canGenerate && !manualSelectionPending.current, reason: 'Wait for all subject selections to be ready and review each image.' }],
      notice: [inputError, error, statusMessage, 'These are views of one subject. Batch processing uses individual jobs. Refine individual subject selections on desktop.'].filter(Boolean).join(' ') },
    edit: (field, value) => {
      if (busy || manualSelectionPending.current) throw new Error('Wait for the current desktop operation.');
      if (field === 'apply_all') setApplyToAll(Boolean(value));
      else if (field === 'texture') generationSettings.setGenerateTex(Boolean(value));
      else if (field === 'cadfit' && experimentalTools) generationSettings.setCadfit(Boolean(value));
      else if (field === 'steps' || field === 'guidance' || field === 'octree') generationSettings.handleSliderChange(field, Number(value));
      else {
        const [setting, id] = field.split(':');
        const review = reviews.find(review => companionWorkspace.fileId(review.source) === id);
        if (!review || !['steps', 'guidance'].includes(setting)) throw new Error('This view setting is unavailable.');
        const key = subjectReviewKey(review.source);
        setImageOverrides(previous => ({ ...previous, [key]: { ...(previous[key] || generationSettings.genSettings), [setting]: Number(value) } }));
      }
    },
    act: async () => { companionWorkspace.assertReviewed(); await continueReview(); },
  });

  return (
    <section
      style={{ position: 'relative', width: '100%', height: '100%', display: 'flex', flexDirection: 'column', background: '#050508', overflow: 'visible' }}
      onDragOver={event => event.preventDefault()}
      onDrop={event => { event.preventDefault(); if (!busy) add(Array.from(event.dataTransfer.files)); }}
    >
      <header className="project-workflow-toolbar" style={generationLayout.toolbar}>
        <ProjectExplorerToggle />
        <button type="button" className="btn btn-primary" disabled={busy || activeReview?.status === 'selecting'} onClick={() => void retrySelection()} style={{ height: 32, borderRadius: 6, padding: '0 14px', fontSize: 12, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <SparklesIcon size={14} />
          <span>Auto Select</span>
        </button>
        <button type="button" className="btn btn-ghost" disabled={busy || activeReview?.status !== 'ready'} onClick={() => {
          lassoPointsRef.current = [];
          setLassoRevision(revision => revision + 1);
          setReselecting(value => !value);
        }} style={{ height: 32, borderRadius: 6, padding: '0 12px', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {reselecting ? (
            <>
              <XIcon size={12} />
              <span>Cancel</span>
            </>
          ) : (
            <>
              <LassoIcon size={14} />
              <span>Reselect</span>
            </>
          )}
        </button>
        <div style={{ flex: 1 }} />
        {modelId && (
          <span style={{
            fontSize: 11,
            fontWeight: 600,
            padding: '3px 8px',
            borderRadius: 6,
            background: modelId === 'vggt-omega' ? 'rgba(245, 158, 11, 0.15)' : 'rgba(59, 130, 246, 0.15)',
            color: modelId === 'vggt-omega' ? '#f59e0b' : '#60a5fa',
            border: `1px solid ${modelId === 'vggt-omega' ? 'rgba(245, 158, 11, 0.3)' : 'rgba(59, 130, 246, 0.3)'}`,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
          }}>
            {modelId === 'vggt-omega' ? 'VGGT-Omega (adapter pending)' : 'Genie Fusion'}
          </span>
        )}
      </header>

      <div style={{ flex: 1, width: '100%', minHeight: 0, display: 'flex', overflow: 'hidden', position: 'relative' }}>
        <SubjectReviewTools reselecting={reselecting} selecting={activeReview?.status === 'selecting'} disabled={busy}
          canReselect={activeReview?.status === 'ready'} canRemove={files.length > 2}
          onReselect={() => setReselecting(true)} onAutoSelect={() => void retrySelection()} onRemove={removeSelected} />

        <div style={{ flex: 1, minWidth: 0, height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden', position: 'relative' }}>
          <SubjectReviewStatus message={statusMessage} error={activeReview?.status === 'error'} />

          <div style={{ flex: 1, minHeight: 0, position: 'relative', overflow: 'hidden', background: '#050508' }}>
            <div style={{ position: 'absolute', inset: '68px 28px 112px', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
              <canvas
                ref={canvasRef}
                aria-label={files[activeIndex] ? `Subject selection for image ${activeIndex + 1}: ${files[activeIndex].name}` : 'Subject selection preview'}
                onPointerDown={event => {
                  if (!reselecting) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  lassoPointsRef.current = [canvasPoint(event)];
                  drawCanvas();
                }}
                onPointerMove={event => {
                  if (!reselecting || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                  lassoPointsRef.current.push(canvasPoint(event));
                  drawCanvas();
                }}
                onPointerUp={event => void finishReselection(event)}
                style={{
                  display: displayUrl ? 'block' : 'none', width: 'auto', height: 'auto', maxWidth: '100%', maxHeight: '100%',
                  cursor: reselecting ? 'crosshair' : 'default', touchAction: 'none', background: '#85868a',
                  boxShadow: '0 0 0 1px rgba(255,255,255,.04)', userSelect: 'none', WebkitUserSelect: 'none',
                }}
              />
              {!displayUrl && <div role="status" style={{ color: 'var(--text-muted)', fontSize: 13 }}>{statusMessage}</div>}
            </div>

            <GenerationHistoryRail
              label="Multi-view photos"
              selectedId={files[activeIndex] ? subjectReviewKey(files[activeIndex]) : null}
              artifacts={files.map((file, index) => {
                const review = reviews[index];
                const thumbnail = review?.selectedPreviewUrl || originalPreviews[index]?.url;
                return {
                  id: subjectReviewKey(file),
                  previewUrl: thumbnail,
                  label: `Review image ${index + 1}, ${file.name}, ${review?.reviewed ? 'reviewed' : 'not reviewed'}`,
                  itemNumber: index + 1,
                  isLoading: !thumbnail && review?.status === 'selecting',
                  statusText: !thumbnail && review?.status !== 'selecting' ? (review?.status === 'error' ? 'Error' : 'Queued') : undefined,
                  statusTone: review?.status === 'error' ? 'error' : 'queued',
                  disabled: busy,
                };
              })}
              onSelect={id => {
                const nextIndex = files.findIndex(file => subjectReviewKey(file) === id);
                if (nextIndex < 0) return;
                lassoPointsRef.current = [];
                setLassoRevision(revision => revision + 1);
                setReselecting(false);
                setSelectedIndex(nextIndex);
              }}
              style={{
                position: 'absolute',
                left: '50%',
                bottom: 12,
                transform: 'translateX(-50%)',
                zIndex: 50,
                maxWidth: 'calc(100% - 32px)',
              }}
            />
          </div>
        </div>

        <aside style={generationLayout.sidebar}>
          <div style={generationLayout.body}>
            <fieldset disabled={busy} style={generationLayout.fieldset}>
              <FusionSettingsControls settings={generationSettings}
                photos={files.map((file, index) => ({ key: subjectReviewKey(file), name: file.name, preview: originalPreviews[index]?.url }))}
                applyToAll={applyToAll} setApplyToAll={value => {
                  if (!value) setImageOverrides(current => Object.fromEntries(files.map(file => {
                    const key = subjectReviewKey(file);
                    return [key, current[key] ?? { steps: generationSettings.genSettings.steps, guidance: generationSettings.genSettings.guidance }];
                  })));
                  setApplyToAll(value);
                }} overrides={imageOverrides} setOverride={(key, value) => setImageOverrides(current => ({ ...current, [key]: value }))}
                legacy={legacyGeneration} fusion25={fusion25} setFusion25={setFusion25} />
            </fieldset>
            <div style={{ color: 'var(--text-secondary)', fontSize: 12, lineHeight: 1.55 }}>
              Add 2–20 photos from different angles. Overlap helps establish geometry. Sparse views may rely heavily on inferred shape; inspect reconstruction support before using the result. Printable geometry is validated separately.
            </div>
            {modelId === 'vggt-omega' && (
              <div role="alert" style={{
                color: '#f59e0b',
                background: 'rgba(245, 158, 11, 0.08)',
                border: '1px solid rgba(245, 158, 11, 0.28)',
                borderRadius: 6,
                padding: '10px 12px',
                fontSize: 12,
                lineHeight: 1.45,
              }}>
                <div style={{ fontWeight: 650, marginBottom: 4 }}>VGGT-Omega (adapter pending)</div>
                VGGT-Omega weights are downloaded, but the multi-view inference adapter is not implemented yet in the backend. Use the titlebar Back arrow to return to the composer and select <strong>Genie Fusion</strong> to generate 3D.
              </div>
            )}
            {(inputError || error || !routeValid) && (
              <div role={inputError || error ? 'alert' : 'status'} style={{ color: inputError || error ? 'var(--red-400)' : 'var(--text-muted)', fontSize: 12, lineHeight: 1.4 }}>
                {inputError || error || 'Use 2–20 overlapping photos.'}
              </div>
            )}
          </div>
          <div style={generationLayout.footer}>
            <button type="button" className="btn btn-primary" onClick={continueReview}
              disabled={busy || !canGenerate || reselecting || modelId === 'vggt-omega'}
              style={generationLayout.generateButton}>
              {busy ? 'Preparing…' : modelId === 'vggt-omega' ? 'Select Genie Fusion to Generate' : files.length === 0 ? 'Add photos to continue' : canGenerate ? 'Generate 3D →' : 'Preparing photos…'}
            </button>
          </div>
        </aside>
      </div>
    </section>
  );
}
