import { DocumentDock, DocumentNavigationControls, useDocumentLayout } from './features/documents/DocumentDock';
import { registerDocumentProjectOpener } from './features/documents/registry';
import { useProjectStages, useStageNavigation } from './features/navigation/store';
import type { ProjectStage, StageContext } from './features/navigation/stages';
import { useDocumentDock } from './features/documents/store';
import { companionWorkspace, workspaceHistory } from './features/phone/workspaceDesktop';
import { buildCompactPreview3d } from './features/phone/preview3dFallback';
import {
  DEFAULT_PREVIEW_EDIT_STATE,
  parsePreviewEditPayload,
  type Preview3DMetadata,
  type PreviewEditState,
  type WorkspaceMediaItem,
  type WorkspaceProjectSummary,
} from './features/phone/workspaceProtocol';
import { useCompanionWorkspace } from './features/phone/useCompanionWorkspace';
import { useWorkspaceJob } from './features/phone/useWorkspaceJob';
import { MemoryCleanup } from './components/MemoryCleanup';
import { referencePrompt } from './components/referenceInstructions';
import { RemotePairingProvider } from './features/phone/RemotePairing';
import { useProjectLibraryStore } from './store/useProjectLibraryStore';
import { isShuttingDown, beginShutdown } from './appLifecycle';
import React, { useState, useCallback, useRef } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { AnimatePresence, motion } from 'framer-motion';
import './styles/globals.css';
import { DropZone } from './components/DropZone';
import { MultiImageInput } from './components/MultiImageInput';
import type { ReconstructionSelection } from './components/MultiImageInput';
import { SegmentView } from './components/SegmentView';
import { ReferenceGenerationVisualizer } from './components/ReferenceGenerationVisualizer';
import { ProgressOverlay } from './components/ProgressOverlay';
import { Viewport3D, type ViewportPreviewController } from './components/Viewport3D';
import { useModelingStore } from './features/modeling/useModelingStore';
import { SCRATCH_SCENE_ID, TUTORIAL_SCENE_ID } from './features/modeling/types';
import { GuidanceHost } from './features/guidance/GuidanceHost';
import { useGuidanceStore } from './features/guidance/useGuidanceStore';
import type { TourSource } from './features/guidance/types';
import { createResetSceneSeriousNotice } from './features/guidance/guidanceCatalog';
import { ProjectExplorer, ProjectExplorerToggle, ProjectAssetView } from './components/ProjectExplorer';
import { projectSources } from './components/projectExplorerTree';
import { runProjectNavigation, useProjectExplorer, type ExplorerTarget } from './store/useProjectExplorer';
import { TitleBar } from './components/TitleBar';
import { ViewportEditsBlocked } from './store/useViewportEdits';
import { DevToolsModal } from './components/DevTools/DevToolsModal';
import { LiquidGeneration } from './features/generation/LiquidGeneration';
import { PrintBuildPreview } from './components/PrintBuildPreview';
import { useLiquidTransition, useReviewFade } from './features/generation/useLiquidTransition';
import { SaveExportHub } from './features/save-export/SaveExportHub';
import { CloseGuardModal } from './components/CloseGuard/CloseGuardModal';
import { HardwareMeter, type HardwareStats } from './components/HardwareMeter';
import { useProjectStore } from './store/useProjectStore';
import { activeProjectRuntime, generationQueue, projectSessions, useProjectSessions, sessionBatchActions } from './features/projects/projectSessions';
import { QueuedGenerationCancelled } from './features/projects/generationQueue';
import { enqueuePromptBatch } from './features/projects/queuedPromptBatch';
import { ProjectGenerationControls } from './features/projects/ProjectGenerationControls';
import { ProjectJobObservers } from './features/projects/ProjectJobObservers';
import { reviewProjectSessionsBeforeClose } from './features/projects/closeSessions';
import { useDevStore } from './store/useDevStore';
import { useMediaLibraryStore } from './store/useMediaLibraryStore';
import { mediaLibraryFileUrl } from './store/mediaLibraryTransport';
import { navigationVisible, useExpandedView, useExpandedViewStore } from './store/useExpandedView';
import { FusionInspector } from './components/FusionInspector';
import { SetupWizard } from './components/SetupWizard';
import type { CutterInput } from './features/cookie-cutter/intake';
import type { CutterWorkspaceNavigation } from './features/cookie-cutter/CookieCutterWorkspace';
const CookieCutterWorkspace = React.lazy(() => import('./features/cookie-cutter/CookieCutterWorkspace').then(module => ({ default: module.CookieCutterWorkspace })));
import { BatchReviewWorkspace } from './features/batch/BatchReviewWorkspace';
import { PromptBatchGenerationSettings } from './features/batch/BatchGenerationSettings';
import { batchRequest, childProjectPath } from './features/batch/batchApi';
import type { BatchGroup } from './features/batch/batchApi';
import {
  batchReviewCount,
  createBatchReview,
  hydrateBatchReviewDraft,
  reviewImages,
  reviewPrompts,
  selectActiveBatchJob,
  shouldOpenBatchItemInViewport,
  validateBatchReview,
} from './features/batch/batchReviewModel';
import type { BatchReviewDraft } from './features/batch/batchReviewModel';
import { fusionCompletionPolicy } from './components/fusionCompletion';
import {
  WorkspaceRevealShell,
  NavigationUnderlay,
  WorkspaceSurface,
  NavigationHoverPreview,
} from './components/Shell';

const API = 'http://127.0.0.1:8765';

// ── View states ──────────────────────────────────────────────────


interface AppToast {
  id: string;
  type: 'error' | 'warning' | 'info' | 'success';
  title: string;
  message: string;
}

export type ApiConnectionState = 'connecting' | 'loading' | 'ready' | 'offline' | 'reconnecting';

interface NativeBackendStatus {
  phase: 'starting' | 'ready' | 'restarting' | 'external' | 'degraded' | 'stopped' | 'shutting_down';
  message: string;
  managed: boolean;
  pid?: number;
  restartCount: number;
  processTreeGuarded: boolean;
  lastExitReason?: string;
  fatalCrash?: boolean;
}

interface NativeBackendLog {
  stream: 'stdout' | 'stderr';
  line: string;
}

interface ApiStatusProps {
  onStatusChange?: (status: ApiConnectionState, prev: ApiConnectionState, native?: NativeBackendStatus | null) => void;
  contextStatus?: string;
}

const ApiStatus: React.FC<ApiStatusProps> = ({ onStatusChange, contextStatus }) => {
  const [connState, setConnState] = useState<ApiConnectionState>('connecting');
  const [progress, setProgress] = useState<number>(0);
  const [statusMsg, setStatusMsg] = useState<string>('');
  const [nativeStatus, setNativeStatus] = useState<NativeBackendStatus | null>(null);
  const [nativeLog, setNativeLog] = useState<string>('');
  const prevConnStateRef = useRef<ApiConnectionState>('connecting');

  React.useEffect(() => {
    if (!isTauri()) return;

    let disposed = false;
    const unlisten: Array<() => void> = [];
    invoke<NativeBackendStatus>('backend_status')
      .then((status) => {
        if (!disposed) setNativeStatus(status);
      })
      .catch(() => {});
    listen<NativeBackendStatus>('backend-status', ({ payload }) => {
      if (!disposed) setNativeStatus(payload);
    }).then((stop) => disposed ? stop() : unlisten.push(stop));
    listen<NativeBackendLog>('backend-log', ({ payload }) => {
      if (!disposed) setNativeLog(payload.line.slice(0, 100));
    }).then((stop) => disposed ? stop() : unlisten.push(stop));

    return () => {
      disposed = true;
      unlisten.forEach((stop) => stop());
    };
  }, []);

  const nativeStatusRef = useRef(nativeStatus);
  nativeStatusRef.current = nativeStatus;

  React.useEffect(() => {
    const controller = new AbortController();
    let polling = false;
    const stopped = () => controller.signal.aborted || isShuttingDown();
    let isBooted = false;
    let bootRequested = false;

    const requestBoot = async () => {
      if (bootRequested || stopped()) return;
      if (isTauri()) void invoke('frontend_milestone', { milestone: 'start-boot' });
      const response = await fetch(`${API}/start_boot`, { method: 'POST', signal: controller.signal });
      if (response.ok) {
        const result = await response.json();
        bootRequested = result.status !== 'setup_required';
      }
    };

    const checkHealth = async () => {
      if (stopped() || polling) return;
      polling = true;
      try {
        if (!isBooted) {
          const res = await fetch(`${API}/boot_status`, { cache: 'no-store', signal: controller.signal });
          if (res.ok) {
            if (!bootRequested && isTauri()) void invoke('frontend_milestone', { milestone: 'api-reachable' });
            await requestBoot();
            const data = await res.json();
            if (stopped()) return;
            setProgress(data.progress || 0);
            setStatusMsg(data.status || '');
            if (data.progress >= 100) {
              if (isTauri()) void invoke('frontend_milestone', { milestone: 'boot-ready' });
              isBooted = true;
              const next: ApiConnectionState = 'ready';
              const prev = prevConnStateRef.current;
              prevConnStateRef.current = next;
              setConnState(next);
              if (!stopped()) onStatusChange?.(next, prev, nativeStatusRef.current);
            } else {
              const next: ApiConnectionState = 'loading';
              const prev = prevConnStateRef.current;
              prevConnStateRef.current = next;
              setConnState(next);
              if (!stopped()) onStatusChange?.(next, prev, nativeStatusRef.current);
            }
            return;
          }
        }

        const res = await fetch(`${API}/health`, { cache: 'no-store', signal: controller.signal });
        if (res.ok) {
          const data = await res.json();
          if (stopped()) return;
          if (data.status === 'ok') {
            const next: ApiConnectionState = isBooted ? 'ready' : 'loading';
            if (!isBooted) setStatusMsg('API reachable; waiting for initialization');
            const prev = prevConnStateRef.current;
            if (prev !== next) {
              prevConnStateRef.current = next;
              setConnState(next);
              if (!stopped()) onStatusChange?.(next, prev, nativeStatusRef.current);
            }
            return;
          }
        }

        isBooted = false;
        bootRequested = false;
        const next: ApiConnectionState = prevConnStateRef.current === 'ready' ? 'reconnecting' : 'offline';
        const prev = prevConnStateRef.current;
        if (prev !== next) {
          prevConnStateRef.current = next;
          setConnState(next);
          if (!stopped()) onStatusChange?.(next, prev, nativeStatusRef.current);
        }
      } catch {
        if (stopped()) return;
        isBooted = false;
        bootRequested = false;
        const next: ApiConnectionState = prevConnStateRef.current === 'ready' ? 'reconnecting' : 'offline';
        const prev = prevConnStateRef.current;
        if (prev !== next) {
          prevConnStateRef.current = next;
          setConnState(next);
          if (!stopped()) onStatusChange?.(next, prev, nativeStatusRef.current);
        }
      }
      finally { polling = false; }
    };

    checkHealth();
    const interval = setInterval(checkHealth, 2000);
    const stop = () => { clearInterval(interval); controller.abort(); };
    window.addEventListener('genie3d:shutting-down', stop);
    return () => { stop(); window.removeEventListener('genie3d:shutting-down', stop); };
  }, [onStatusChange]);

  const backendStarting = nativeStatus?.phase === 'starting';
  const dotColor =
    backendStarting ? '#FBBF24' : connState === 'ready'
      ? '#34D399'
      : connState === 'loading' || connState === 'reconnecting'
      ? '#FBBF24'
      : connState === 'offline'
      ? '#F87171'
      : '#94A3B8';

  const labelText =
    nativeStatus?.phase === 'shutting_down' ? 'Closing Genie 3D…' :
    backendStarting && connState !== 'loading' ? 'Starting backend…' :
    connState === 'ready'
      ? contextStatus || 'Backend online'
      : connState === 'loading'
      ? `${statusMsg || 'Loading model'} (${progress}%)`
      : connState === 'reconnecting'
      ? nativeStatus?.message || 'Backend reconnecting…'
      : connState === 'offline'
      ? nativeStatus?.message || 'API offline'
      : nativeLog || nativeStatus?.message || 'Connecting…';

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, userSelect: 'none', flexShrink: 0 }}>
      <div style={{
        width: 7, height: 7, borderRadius: '50%',
        background: dotColor,
        boxShadow: connState === 'ready' ? '0 0 6px #34D399' : connState === 'loading' || connState === 'reconnecting' ? '0 0 6px #FBBF24' : 'none',
        transition: 'background 0.3s, box-shadow 0.3s',
      }} />
      <span style={{ fontSize: 11, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
        {labelText}
      </span>
    </div>
  );
};

// ── Bottom Status Bar ────────────────────────────────────────────
const StatusBar: React.FC<{
  isIntro?: boolean;
  onStatusChange?: (status: ApiConnectionState, prev: ApiConnectionState, native?: NativeBackendStatus | null) => void;
  contextStatus?: string;
}> = ({ isIntro = false, onStatusChange, contextStatus }) => {
  const [hardwareStats, setHardwareStats] = useState<HardwareStats | null>(null);

  React.useEffect(() => {
    if (!isTauri()) return;

    // Fetch initial stats immediately
    invoke<HardwareStats>('get_hardware_stats')
      .then(setHardwareStats)
      .catch(() => {});

    // Listen for live 1-second telemetry broadcast from Rust
    let unlisten: (() => void) | undefined;
    listen<HardwareStats>('hardware-stats', (event) => {
      setHardwareStats(event.payload);
    }).then(fn => {
      unlisten = fn;
    });

    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const cpuPct = hardwareStats?.cpuUsagePercent ?? 0;
  const gpuPct = hardwareStats?.gpuUsagePercent;
  const ramUsedGb = hardwareStats ? (hardwareStats.ramUsedBytes / (1024 ** 3)).toFixed(1) : '0';
  const ramTotalGb = hardwareStats ? (hardwareStats.ramTotalBytes / (1024 ** 3)).toFixed(0) : '0';
  const ramPct = hardwareStats && hardwareStats.ramTotalBytes > 0
    ? (hardwareStats.ramUsedBytes / hardwareStats.ramTotalBytes) * 100
    : 0;

  const vramUsedGb = hardwareStats?.vramUsedBytes != null ? (hardwareStats.vramUsedBytes / (1024 ** 3)).toFixed(1) : null;
  const vramTotalGb = hardwareStats?.vramTotalBytes != null ? (hardwareStats.vramTotalBytes / (1024 ** 3)).toFixed(1) : null;
  const vramPct = hardwareStats?.vramUsedBytes != null && hardwareStats?.vramTotalBytes
    ? (hardwareStats.vramUsedBytes / hardwareStats.vramTotalBytes) * 100
    : 0;

  const gpuTooltip = hardwareStats?.gpuName
    ? `${hardwareStats.gpuName}\nGPU Utilization: ${gpuPct !== null && gpuPct !== undefined ? Math.round(gpuPct) : 0}%\nVRAM: ${vramUsedGb || 0} / ${vramTotalGb || 0} GB`
    : undefined;

  return (
    <div
      data-guide-anchor="status-bar"
      style={{
        height: 24,
        width: '100%',
        background: 'var(--bg-base)',
        borderTop: '1px solid var(--border)',
        display: 'flex',
        alignItems: 'center',
        padding: '0 12px',
        zIndex: 1000,
        boxSizing: 'border-box',
      }}
    >

      {/* Spacer pushing telemetry HUD and status to the right */}
      <div style={{ flex: 1 }} />

      {/* Right-aligned telemetry HUD & Backend Status cluster */}
      <motion.div
        initial={isIntro ? { opacity: 0, y: 20 } : { opacity: 1, y: 0 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.38, delay: isIntro ? 1.05 : 0, ease: 'easeOut' }}
        style={{ display: 'flex', alignItems: 'center', gap: 14 }}
      >
        {hardwareStats ? (
          <>
            <HardwareMeter
              label="CPU"
              text={`${Math.round(cpuPct)}%`}
              percent={cpuPct}
            />
            <HardwareMeter
              label="GPU"
              text={gpuPct !== null && gpuPct !== undefined ? `${Math.round(gpuPct)}%` : 'N/A'}
              percent={gpuPct ?? 0}
              tooltip={gpuTooltip}
            />
            <MemoryCleanup><HardwareMeter
              label="RAM"
              text={`${ramUsedGb} / ${ramTotalGb} GB`}
              percent={ramPct}
            /></MemoryCleanup>
            <HardwareMeter
              label="VRAM"
              text={vramUsedGb && vramTotalGb ? `${vramUsedGb} / ${vramTotalGb} GB` : 'N/A'}
              percent={vramPct}
              tooltip={gpuTooltip}
            />
          </>
        ) : (
          <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-dim)' }}>
            Telemetry initializing…
          </div>
        )}

        {/* Subtle vertical divider between HW HUD and backend status */}
        <div style={{ width: 1, height: 11, background: 'rgba(255, 255, 255, 0.12)', margin: '0 2px' }} />

        {/* Backend Status */}
        <ApiStatus onStatusChange={onStatusChange} contextStatus={contextStatus} />
      </motion.div>
    </div>
  );
};

// ── App ──────────────────────────────────────────────────────────
const { setBatchSelected, setActiveBatchGroup, setActiveBatchItemId, setBatchFocusItemId,
  setBatchReviewDraft, setBatchStagedFiles, setBatchReviewOpen } = sessionBatchActions;

export default function App() {
  const documentLayout = useDocumentLayout();
  const explorerOpen = useProjectExplorer(s => s.open);
  const explorerProject = useProjectStore(s => s.activeConceptId);
  const explorerMesh = useProjectStore(s => s.activeMeshId);
  const legacyGeneration = useDevStore(state => state.legacyGeneration);
  projectSessions.initialize({
    view: 'drop',
    selectedModelId: localStorage.getItem('genie3d:selected_model') || 'flux2-klein-4b',
  });
  const activeSession = useProjectSessions(s => s.sessions.find(session => session.id === s.activeId)!);
  const state = activeSession.workspace;
  const setState = projectSessions.updateActive;
  const setGenerationProgress = useCallback((progress: number) => projectSessions.capture().setGenerationProgress(progress), []);
  const [newProjectChoiceOpen, setNewProjectChoiceOpen] = useState(false);
  const retainComposerPrompt = useCallback((prompt: string) => {
    projectSessions.updateActive(previous => previous.composerPrompt === prompt ? previous : { ...previous, composerPrompt: prompt });
  }, []);
  const [cookieCutterOpen, setCookieCutterOpen] = useState(false);
  const [cookieCutterSession, setCookieCutterSession] = useState<string | null>(null);
  const [cookieCutterSelected, setCookieCutterSelected] = useState(false);
  const [photogrammetrySelected, setPhotogrammetrySelected] = useState(false);
  const [cookieCutterStagedFiles, setCookieCutterStagedFiles] = useState<File[]>([]);
  const [cookieCutterInput, setCookieCutterInput] = useState<CutterInput | undefined>();
  const [cutterNavigation, setCutterNavigation] = useState<CutterWorkspaceNavigation | null>(null);
  const [stageOwner, setStageOwner] = useState<ProjectStage>('composer');
  const editorBlocked = useProjectExplorer(s => s.editorBlockedReason);
  const editorNavigating = useProjectExplorer(s => s.navigating);
  const cutterProject = useProjectStore(s => s.cutterProject);
  const selectCookieCutter = useCallback(() => { setBatchSelected(false); setPhotogrammetrySelected(false); setCookieCutterSelected(true); }, []);
  const clearCookieCutter = useCallback(() => setCookieCutterSelected(false), []);
  const clearPhotogrammetry = useCallback(() => setPhotogrammetrySelected(false), []);
  const batchSelected = activeSession.batch.selected;
  const activeBatchGroup = activeSession.batch.group;
  const activeBatchItemId = activeSession.batch.itemId;
  const batchFocusItemId = activeSession.batch.focusItemId;
  const loadedBatchItemKeyRef = useRef<string>('');
  const loadingBatchItemKeyRef = useRef<string>('');
  const batchOpenRequestRef = useRef(0);
  const activeBatchGroupRef = useRef(activeBatchGroup);
  React.useLayoutEffect(() => { activeBatchGroupRef.current = activeBatchGroup; }, [activeBatchGroup]);
  const batchGroupId = activeBatchGroup?.id ?? null;
  const clearActiveBatchGroup = useCallback(() => {
    setActiveBatchGroup(null);
    setActiveBatchItemId(null);
    setBatchFocusItemId(null);
    loadedBatchItemKeyRef.current = '';
    loadingBatchItemKeyRef.current = '';
  }, []);
  React.useEffect(() => {
    if (state.view === 'segment' || state.view === 'multi' || state.view === 'reference' || state.view === 'generating') {
      clearActiveBatchGroup();
    }
  }, [state.view, clearActiveBatchGroup]);
  const batchReviewDraft = activeSession.batch.reviewDraft;
  const batchStagedFiles = activeSession.batch.stagedFiles;
  const batchReviewOpen = activeSession.batch.reviewOpen;
  const batchDraftRef = useRef(batchReviewDraft);
  React.useLayoutEffect(() => { batchDraftRef.current = batchReviewDraft; }, [batchReviewDraft]);
  const closeBatchReview = useCallback(() => {
    const draft = batchDraftRef.current;
    if (draft?.kind === 'images' && !draft.groupId) setBatchStagedFiles(draft.images.map(item => item.file));
    setBatchReviewOpen(false);
    if (!activeBatchGroupRef.current) {
      setState(previous => ({ ...previous, view: 'drop' }));
    }
  }, []);
  const changeBatchReview = useCallback((update: (draft: BatchReviewDraft) => BatchReviewDraft) => {
    setBatchReviewDraft(value => value ? update(value) : value);
  }, []);
  const openBatchReview = useCallback((input: File[] | string) => {
    try {
      const incoming = createBatchReview(input);
      if (Array.isArray(input) && !incoming.images.length) throw new Error('Use PNG, JPEG or WebP images up to 32 MiB.');
      setBatchReviewDraft(previous => {
        if (!previous || previous.groupId) return incoming;
        if (Array.isArray(input)) {
          const key = (file: File) => `${file.webkitRelativePath || file.name}:${file.size}:${file.lastModified}`;
          const known = new Map<string, typeof previous.images>();
          previous.images.forEach(item => {
            const sourceKey = key(item.sheet?.file ?? item.file);
            const items = known.get(sourceKey) ?? []; items.push(item); known.set(sourceKey, items);
          });
          const images = reviewImages(input).flatMap(item => {
            const retained = known.get(key(item.file)) ?? [];
            return retained.length ? retained : [item];
          });
          return { ...previous, kind: 'images', images, selectedId: images.some(item => item.id === previous.selectedId) ? previous.selectedId : images[0]?.id ?? null };
        }
        const added = reviewPrompts(input).filter(row => !previous.prompts.some(item => item.prompt === row.prompt && item.count === row.count));
        return { ...previous, kind: 'prompts', prompts: [...previous.prompts, ...added], selectedId: added[0]?.id ?? previous.prompts[0]?.id ?? null };
      });
      setBatchSelected(true); setBatchReviewOpen(true);
    } catch (reason) { setState(previous => ({ ...previous, error: reason instanceof Error ? reason.message : String(reason) })); }
  }, []);
  const openBatchReviewFiles = useCallback((files?: File[]) => {
    if (files?.length) openBatchReview(files);
  }, [openBatchReview]);
  const emptyPromptBatchDraft = React.useMemo(() => ({ ...createBatchReview(''), id: `prompt-settings-${activeSession.id}` }), [activeSession.id]);
  const promptBatchSettingsDraft = { ...(batchReviewDraft ?? emptyPromptBatchDraft), kind: 'prompts' as const };
  const changePromptBatchSettings = (update: (draft: BatchReviewDraft) => BatchReviewDraft) => {
    setBatchReviewDraft(previous => update(previous ?? emptyPromptBatchDraft));
  };
  const openCustomBatchPrompts = useCallback(async (prompts: string[], count = 1) => {
    const rows = prompts.map(prompt => prompt.trim()).filter(Boolean).map(prompt => ({ id: crypto.randomUUID(), prompt, count }));
    if (!rows.length) return;
    const origin = projectSessions.active();
    if (!origin) throw new Error('Project session is unavailable.');
    const previous = origin.batch.reviewDraft;
    const incoming = createBatchReview(rows[0].prompt);
    let draft: BatchReviewDraft = { ...incoming,
      name: previous && (!previous.groupId || previous.promptSubmissionKey) && previous.name.toLowerCase() !== 'batch project' ? previous.name : incoming.name,
      settings: previous?.settings ?? incoming.settings,
      mode: previous?.mode ?? incoming.mode, workers: previous?.workers ?? incoming.workers,
      manualOverride: previous?.manualOverride ?? incoming.manualOverride,
      prompts: rows, selectedId: rows[0].id,
    };
    const validation = validateBatchReview(draft);
    if (validation) throw new Error(validation);
    const submissionKey = JSON.stringify({ name: draft.name, settings: draft.settings, mode: draft.mode,
      workers: draft.workers, manualOverride: draft.manualOverride, prompts: rows.map(({ prompt, count }) => ({ prompt, count })) });
    if (previous?.promptSubmissionKey === submissionKey) draft.groupId = previous.groupId;
    draft.promptSubmissionKey = submissionKey;
    // Keep the saved group on failure so an unchanged Retry reuses it.
    projectSessions.setBatchField('reviewDraft', draft, origin.id);
    companionWorkspace.beginSubmission();
    let group: BatchGroup;
    if (draft.groupId) {
      group = await batchRequest<BatchGroup>(`/${encodeURIComponent(draft.groupId)}`);
    } else {
      group = await batchRequest<BatchGroup>('', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          name: draft.name, input_kind: 'prompts', settings: draft.settings,
          mode: draft.mode, workers: draft.workers, manual_override: draft.manualOverride,
          stop_after_concepts: true, prompts: rows.map(({ prompt, count }) => ({ prompt, count })),
        }),
      });
      draft = { ...draft, groupId: group.id };
      projectSessions.setBatchField('reviewDraft', draft, origin.id);
    }
    enqueuePromptBatch(group, draft);
    companionWorkspace.confirmSubmission();
    // Keep the composer as the source of future additions. Each saved queue owns
    // its own background session, so another addition cannot replace this one.
    projectSessions.setBatchField('reviewDraft', { ...draft, name: 'Batch project', groupId: null, promptSubmissionKey: undefined }, origin.id);
    if (projectSessions.active()?.id === origin.id) setNavigationOpen(true);
    void useProjectLibraryStore.getState().refresh();
  }, []);
  const clearBatchSelection = useCallback(() => setBatchSelected(false), []);
  const selectBatch = useCallback(() => { setCookieCutterSelected(false); setPhotogrammetrySelected(false); setBatchSelected(true); }, []);
  const handleBatchStart3D = useCallback((group: BatchGroup, focusItemId: string | null) => {
    setCookieCutterSelected(false);
    setPhotogrammetrySelected(false);
    setCookieCutterOpen(false);
    setActiveBatchGroup(group);
    setActiveBatchItemId(focusItemId);
    setBatchFocusItemId(focusItemId);
    loadedBatchItemKeyRef.current = '';
    loadingBatchItemKeyRef.current = '';
    setBatchSelected(true);
    setBatchReviewOpen(false);
    setNavigationOpen(false);
    setState(previous => ({ ...previous, view: 'viewport', glbUrl: undefined, error: undefined }));
  }, []);
  const handleOpenBatchReferences = useCallback(() => {
    const group = activeBatchGroupRef.current;
    if (!group) return;
    const focusId = activeBatchItemId ?? selectActiveBatchJob(group.items || [], null)?.id ?? group.items?.[0]?.id ?? null;
    setBatchReviewDraft(hydrateBatchReviewDraft(group, focusId));
    setBatchFocusItemId(focusId);
    setBatchSelected(true);
    setBatchReviewOpen(true);
  }, [activeBatchItemId]);
  const handleSelectBatchItem = useCallback((itemId: string) => {
    const group = activeBatchGroupRef.current;
    if (!group) return;
    const item = (group.items || []).find(row => row.id === itemId);
    if (!item) return;
    setActiveBatchItemId(item.id);
    setBatchFocusItemId(item.id);
    if (item.status === 'CONCEPT_READY') {
      setBatchReviewDraft(hydrateBatchReviewDraft(group, item.id));
      setBatchReviewOpen(true);
      return;
    }
    if (item.status === 'SUCCEEDED' && item.result?.project) {
      const key = `${group.id}:${item.id}:${item.attempt}:${item.result.project}`;
      if (loadedBatchItemKeyRef.current === key && state.glbUrl) return;
      loadedBatchItemKeyRef.current = '';
      setState(previous => ({ ...previous, view: 'viewport', glbUrl: undefined, error: undefined }));
      return;
    }
    loadedBatchItemKeyRef.current = '';
    loadingBatchItemKeyRef.current = '';
    setState(previous => ({ ...previous, view: 'viewport', glbUrl: undefined, error: undefined }));
  }, [state.glbUrl]);
  const activeBatchNeedsPoll = Boolean(
    activeBatchGroup?.id
    && (['RUNNING', 'WAITING', 'PAUSING', 'CANCELLING'].includes(activeBatchGroup.status)
      || (activeBatchGroup.items || []).some(item => item.status === 'RUNNING' || item.status === 'QUEUED')),
  );
  React.useEffect(() => {
    const groupId = activeBatchGroup?.id;
    const ownerId = activeSession.id;
    if (!groupId || !activeBatchNeedsPoll) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const updated = await batchRequest<BatchGroup>(`/${encodeURIComponent(groupId)}?offset=0&limit=200`);
        if (cancelled || useProjectSessions.getState().activeId !== ownerId) return;
        setActiveBatchGroup(updated);
        const stillActive = ['RUNNING', 'WAITING', 'PAUSING', 'CANCELLING'].includes(updated.status)
          || (updated.items || []).some(item => item.status === 'RUNNING' || item.status === 'QUEUED');
        if (stillActive) {
          timer = window.setTimeout(() => { void poll(); }, 1000);
        }
      } catch {
        if (!cancelled) timer = window.setTimeout(() => { void poll(); }, 2000);
      }
    };
    timer = window.setTimeout(() => { void poll(); }, 1000);
    return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [activeBatchGroup?.id, activeBatchNeedsPoll, activeSession.id]);
  const [isIntro, setIsIntro] = useState<boolean>(true);
  const [navigationRequestedOpen, setNavigationOpen] = useState(false);
  const expandedViewCount = useExpandedViewStore(state => state.activeCount);
  const isNavigationOpen = navigationVisible(navigationRequestedOpen, expandedViewCount);
  const isHubOpen = useProjectStore(s => s.isHubOpen);
  useExpandedView(isHubOpen);

  const [isHoverPreviewOpen, setIsHoverPreviewOpen] = useState(false);
  const hoverPreviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const toggleNavigation = useCallback(() => {
    setIsHoverPreviewOpen(false);
    if (hoverPreviewTimerRef.current) clearTimeout(hoverPreviewTimerRef.current);
    if (hoverLeaveTimerRef.current) clearTimeout(hoverLeaveTimerRef.current);
    setNavigationOpen(prev => !prev);
  }, []);

  const handleHoverNavigationEnter = useCallback(() => {
    if (isNavigationOpen) return;
    if (hoverLeaveTimerRef.current) {
      clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
    hoverPreviewTimerRef.current = setTimeout(() => {
      setIsHoverPreviewOpen(true);
    }, 110);
  }, [isNavigationOpen]);

  const handleHoverNavigationLeave = useCallback(() => {
    if (hoverPreviewTimerRef.current) {
      clearTimeout(hoverPreviewTimerRef.current);
      hoverPreviewTimerRef.current = null;
    }
    hoverLeaveTimerRef.current = setTimeout(() => {
      if (!useExpandedViewStore.getState().activeCount) setIsHoverPreviewOpen(false);
    }, 240);
  }, []);

  const handlePopupMouseEnter = useCallback(() => {
    if (hoverLeaveTimerRef.current) {
      clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
  }, []);

  const handlePopupMouseLeave = useCallback(() => {
    hoverLeaveTimerRef.current = setTimeout(() => {
      if (!useExpandedViewStore.getState().activeCount) setIsHoverPreviewOpen(false);
    }, 180);
  }, []);

  // Dismiss hover sneak-peek if user clicks outside
  React.useEffect(() => {
    if (!isHoverPreviewOpen) return;
    const handleGlobalMouseDown = (e: MouseEvent) => {
      if (useExpandedViewStore.getState().activeCount) return;
      const target = e.target as HTMLElement | null;
      if (target && !target.closest('.titlebar-underlay-toggle') && !target.closest('.navigation-hover-preview')) {
        setIsHoverPreviewOpen(false);
      }
    };
    window.addEventListener('mousedown', handleGlobalMouseDown);
    return () => window.removeEventListener('mousedown', handleGlobalMouseDown);
  }, [isHoverPreviewOpen]);
  const { isGeneratingRef, meshEpochRef, conceptEpochRef, activeMeshJobRef, interruptedJobRef } = activeProjectRuntime;
  const projectInputRef = useRef<HTMLInputElement>(null);
  const [isOpeningProject, setIsOpeningProject] = useState(false);
  React.useEffect(() => {
    if (isOpeningProject || state.view !== 'viewport' || state.glbUrl || state.isRegenerating || activeBatchGroup || state.jobId === SCRATCH_SCENE_ID) return;
    const session = projectSessions.active();
    // Recover an orphaned stage left by an older/stale navigation without
    // clearing the project's draft, inputs, results or background owners.
    if (session?.id === activeSession.id && session.workspace.view === 'viewport' && !session.workspace.glbUrl && !session.batch.group && session.workspace.jobId !== SCRATCH_SCENE_ID) {
      projectSessions.setWorkspace(session.id, previous => ({ ...previous, view: 'drop' }));
    }
  }, [isOpeningProject, state.view, state.glbUrl, state.isRegenerating, activeBatchGroup, state.jobId, activeSession.id]);
  const wasReady = useRef(false);

  const [toast, setToast] = useState<AppToast | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((t: Omit<AppToast, 'id'>, durationMs = 6000) => {
    if (isShuttingDown()) return;
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    const newToast: AppToast = { ...t, id: String(Date.now()) };
    setToast(newToast);
    if (durationMs > 0) {
      toastTimerRef.current = setTimeout(() => {
        setToast(null);
      }, durationMs);
    }
  }, []);
  React.useEffect(() => {
    const failed = (event: Event) => showToast({ type: 'error', title: 'Queued batch needs attention',
      message: (event as CustomEvent<string>).detail }, 8000);
    window.addEventListener('genie:batch-queue-error', failed);
    return () => window.removeEventListener('genie:batch-queue-error', failed);
  }, [showToast]);
  React.useEffect(() => {
    const makePopupSpace = () => {
      if (window.innerWidth < 760 && document.querySelector('.batch-prompt-layer')) setNavigationOpen(false);
    };
    window.addEventListener('genie:batch-popup-open', makePopupSpace);
    window.addEventListener('resize', makePopupSpace);
    return () => {
      window.removeEventListener('genie:batch-popup-open', makePopupSpace);
      window.removeEventListener('resize', makePopupSpace);
    };
  }, []);
  const notifyBatch = useCallback((message: string, warning = false) => {
    showToast({ type: warning ? 'warning' : 'info', title: 'Batch processing', message }, 8000);
  }, [showToast]);

  const handleApiStatusChange = useCallback((status: ApiConnectionState, prev: ApiConnectionState, native?: NativeBackendStatus | null) => {
    if (isShuttingDown()) return;
    const recovering = wasReady.current;
    if (status === 'ready') wasReady.current = true;
    if (recovering && (prev === 'offline' || prev === 'reconnecting') && status === 'ready') {
      const isInterrupted = interruptedJobRef.current && (Date.now() - interruptedJobRef.current.timestamp < 45000);
      if (isInterrupted || native?.fatalCrash) {
        showToast({
          type: 'error',
          title: 'Backend Recovered After Crash',
          message: native?.lastExitReason
            ? `Backend restarted after fatal crash (${native.lastExitReason}). The active 3D generation was aborted.`
            : 'Backend restarted after unexpected termination. The previous 3D generation could not be recovered.',
        }, 10000);
      } else {
        showToast({
          type: 'success',
          title: 'Backend Reconnected',
          message: 'Backend server is online and verified healthy.',
        }, 5000);
      }
      window.dispatchEvent(new CustomEvent('genie3d:api-reconnected'));
    } else if (prev === 'ready' && (status === 'offline' || status === 'reconnecting')) {
      showToast({
        type: 'warning',
        title: 'Backend Connection Lost',
        message: native?.phase === 'restarting'
          ? 'The backend exited unexpectedly. Its supervisor is restarting it.'
          : 'The backend is not responding. Checking its connection…',
      }, 7000);
    }
  }, [showToast]);

  React.useEffect(() => {
    useProjectStore.getState().initNativeEnvironment();
    const timer = setTimeout(() => {
      setIsIntro(false);
    }, 2200);
    return () => clearTimeout(timer);
  }, []);

  // Periodic idle memory dump (every 45s when idle)
  React.useEffect(() => {
    const interval = setInterval(() => {
      if (!useProjectSessions.getState().sessions.some(session => session.status !== 'idle') && state.view !== 'generating') {
        fetch('http://127.0.0.1:8765/memory/clean', { method: 'POST' }).catch(() => {});
      }
    }, 45000);
    return () => clearInterval(interval);
  }, [state.view]);

  // ── Handlers ──────────────────────────────────────────────────
  const handleImageDropped = useCallback(async (file: File, url: string) => {
    const { project, setState } = projectSessions.capture();
    return useProjectStore.getState().requestAction('Save changes before starting another project?', async () => {
      await useMediaLibraryStore.getState().importFiles([file]);
      const baseName = file.name.replace(/\.[^/.]+$/, '');
      project.getState().clearProjectSession();
      project.getState().setProjectName(baseName, false);
      project.getState().setSourceAsset({
        file,
        url,
        sourceKind: 'imported',
        byteSize: file.size,
      });
      project.getState().recordConceptIteration(file, url, undefined, undefined, 'imported');
      setState({ view: 'segment', imageFile: file, imageUrl: url, prompt: undefined });
    });
  }, []);

  const handleMultipleImages = useCallback(async (files: File[], modelId?: string) => {
    const { project, setState } = projectSessions.capture();
    const current = project.getState().multiFiles;
    if (current?.length === files.length && files.every((file, index) => file === current[index])) {
      setState(previous => ({ ...previous, view: 'multi', multiFiles: current }));
      return true;
    }
    return useProjectStore.getState().requestAction('Save changes before starting another project?', async () => {
      await useMediaLibraryStore.getState().importFiles(files);
      project.getState().clearProjectSession();
      project.getState().setProjectName(files[0]?.name.replace(/\.[^/.]+$/, '') || 'Untitled project', false);
      project.getState().setMultiFiles(files);
      // A single-image model/stale preference must not leak into photo routing.
      const effectiveMultiModel = modelId === 'da3-base' ? 'da3-base' : 'genie-fusion';
      setState(previous => ({ ...previous, view: 'multi', multiFiles: files, selectedModelId: effectiveMultiModel }));
    });
  }, []);

  const handleReconstruct = useCallback(async (selection: ReconstructionSelection) => {
    const { session, project, setState, setGenerationProgress, isGeneratingRef, meshEpochRef, meshRequestRef, activeMeshJobRef } = projectSessions.capture();
    companionWorkspace.assertReviewed();
    if (isGeneratingRef.current) return;
    selection = { ...selection, files: [...selection.files], sources: selection.sources && [...selection.sources],
      views: [...selection.views], settings: structuredClone(selection.settings) };
    const fusion25 = !useDevStore.getState().legacyGeneration || selection.settings.fusion25 === true;
    isGeneratingRef.current = true;
    const epoch = ++meshEpochRef.current;
    const effectiveModelId = (selection.settings as any).model_id === 'da3-base' ? 'da3-base' : 'genie-fusion';
    meshRequestRef.current = { generation: { ...selection.settings, fusion25, model_id: effectiveModelId,
      input_count: selection.files.length, octree_res: selection.settings.octree_res } };
    activeMeshJobRef.current = null;
    const file = selection.files[0];
    const preview = URL.createObjectURL(file);
    setGenerationProgress(0);
    setState(previous => ({ ...previous, view: 'generating', jobId: undefined,
      legacyLaser: useDevStore.getState().legacyLaser,
      reconstructionSelection: selection, multiFiles: previous.multiFiles || selection.sources, cutoutUrl: preview, imageUrl: preview,
      isSubmittingMulti: true, generateTexture: Boolean(selection.settings.generate_texture || selection.settings.semantic_materials || selection.settings.advanced_pbr), error: undefined }));
    try {
      await projectSessions.acquire(session.id);
      const form = new FormData();
      selection.files.forEach(file => form.append('images', file));
      (selection.sources || selection.files).forEach(file => form.append('source_images', file));
      form.append('input_kind', selection.kind);
      form.append('model_id', effectiveModelId);
      form.append('views', JSON.stringify(selection.views));
      if (selection.reconstructionId) form.append('reconstruction_id', selection.reconstructionId);
      Object.entries(selection.settings).forEach(([key, value]) => {
        // Multipart duplicates can override the canonical backend above.
        if (key !== 'model_id' && key !== 'fusion25') form.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
      });
      form.append('fusion25', String(fusion25));
      companionWorkspace.beginSubmission();
      const response = await projectSessions.submit(session.id, `${API}/reconstruct`, { method: 'POST', body: form });
      let result: any = null;
      try {
        result = await response.json();
      } catch {}
      if (epoch !== meshEpochRef.current) {
        if (result?.job_id) fetch(`${API}/jobs/${result.job_id}/cancel`, { method: 'POST' }).catch(() => {});
        return;
      }
      if (!response.ok) {
        if (response.status >= 400 && response.status < 500) companionWorkspace.confirmSubmission();
        const errorDetail = result?.detail || result?.error || `Reconstruction request rejected (HTTP ${response.status})`;
        throw new Error(typeof errorDetail === 'string' ? errorDetail : JSON.stringify(errorDetail));
      }
      if (typeof result?.job_id !== 'string' || !result.job_id) throw new Error('Reconstruction returned no generation job. Please try again.');
      companionWorkspace.confirmSubmission();
      meshRequestRef.current = { generation: { ...meshRequestRef.current?.generation,
        reconstruction_id: result.reconstruction_id, pipeline: result.pipeline, seed: result.seed } };
      activeMeshJobRef.current = result.job_id;
      project.getState().setSourceAsset({ file, url: preview, byteSize: file.size });
      project.getState().setMultiFiles(selection.sources || selection.files);
      setState(previous => ({ ...previous, view: 'generating', jobId: result.job_id,
        imageUrl: preview, isSubmittingMulti: false, generateTexture: Boolean(selection.settings.generate_texture || selection.settings.semantic_materials || selection.settings.advanced_pbr) }));
    } catch (error) {
      if (epoch !== meshEpochRef.current) return;
      isGeneratingRef.current = false;
      projectSessions.finish(session.id);
      URL.revokeObjectURL(preview);
      let message = 'Reconstruction failed';
      if (error instanceof Error) {
        message = error.message;
      } else if (typeof error === 'string') {
        message = error;
      }
      if (message.includes('Failed to fetch')) {
        message = 'Unable to reach the Genie 3D backend (http://127.0.0.1:8765). Ensure the service is running.';
      }
      if (error instanceof QueuedGenerationCancelled) message = '';
      setState(previous => ({ ...previous, view: 'multi', jobId: undefined,
        cutoutUrl: undefined, imageUrl: undefined, isSubmittingMulti: false, error: message }));
    }
  }, []);

  const handlePromptSubmit = useCallback(async (
    promptText: string,
    modelId?: string,
    viewMode?: string,
    enableViewOptimizer: boolean = true,
  ) => {
    if (!await useProjectStore.getState().requestAction('Save changes before starting another project?', () => {})) return;
    const { session, project, setState, conceptEpochRef } = projectSessions.capture();
    if (session.status !== 'idle' || session.runtime.isGeneratingRef.current) return;
    companionWorkspace.assertReviewed();
    const effectiveModelId = modelId || localStorage.getItem('genie3d:selected_model') || 'flux2-klein-4b';
    try {
      localStorage.setItem('genie3d:selected_model', effectiveModelId);
    } catch {}

    const safeName = promptText.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').slice(0, 60).replace(/[ .]+$/, '');
    project.getState().clearProjectSession();
    project.getState().setProjectName(safeName || 'Untitled project', false);

    const epoch = ++conceptEpochRef.current;
    const referenceProgressId = crypto.randomUUID();

    setState(prev => ({
      ...prev,
      view: 'segment',
      imageFile: undefined,
      imageUrl: undefined,
      cutoutUrl: undefined,
      composerPrompt: undefined,
      isGeneratingConcept: true,
      referenceProgressId,
      prompt: promptText,
      selectedModelId: effectiveModelId,
      error: undefined,
    }));

    try {
      await projectSessions.acquire(session.id);
      const fd = new FormData();
      fd.append('prompt', referencePrompt(promptText));
      fd.append('progress_id', referenceProgressId);
      fd.append('model_id', effectiveModelId);
      fd.append('view_mode', viewMode || 'auto');
      fd.append('enable_view_optimizer', String(enableViewOptimizer));

      companionWorkspace.beginSubmission();
      const res = await projectSessions.submit(session.id, `${API}/text2image`, { method: 'POST', body: fd });
      if (!res.ok) {
        if (res.status >= 400 && res.status < 500) companionWorkspace.confirmSubmission();
        let errMsg = `Concept error: ${res.statusText}`;
        try {
          const errData = await res.json();
          if (errData.error) errMsg = errData.error;
        } catch {}
        throw new Error(errMsg);
      }
      const data = await res.json();
      if (!data.image_b64) throw new Error('No concept image generated');

      const byteCharacters = atob(data.image_b64);
      const byteNumbers = new Array(byteCharacters.length);
      for (let i = 0; i < byteCharacters.length; i++) {
        byteNumbers[i] = byteCharacters.charCodeAt(i);
      }
      const byteArray = new Uint8Array(byteNumbers);
      const blob = new Blob([byteArray], { type: 'image/png' });
      companionWorkspace.confirmSubmission();
      const safeName = promptText.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').slice(0, 60).replace(/[ .]+$/, '');
      const file = new File([blob], `${safeName || 'prompt'}_concept.png`, { type: 'image/png' });
      const url = URL.createObjectURL(blob);

      if (epoch !== conceptEpochRef.current) return;

      const currentName = project.getState().projectName;
      project.getState().clearProjectSession();
      project.getState().setProjectName(currentName || safeName || 'Untitled project', false);
      project.getState().setSourceAsset({
        file,
        blob,
        url,
        prompt: promptText,
        sourceKind: 'generated',
        byteSize: blob.size,
      });
      project.getState().recordConceptIteration(blob, url, promptText, data.view_plan, 'generated');

      setState(prev => ({
        ...prev,
        view: 'segment',
        imageFile: file,
        imageUrl: url,
        prompt: promptText,
        selectedModelId: effectiveModelId,
        isGeneratingConcept: false,
      }));
    } catch (err) {
      if (epoch !== conceptEpochRef.current) return;
      setState(prev => ({ ...prev, view: 'drop', composerPrompt: promptText, error: err instanceof QueuedGenerationCancelled ? undefined : String(err), isGeneratingConcept: false }));
    } finally {
      projectSessions.finish(session.id);
    }
  }, []);



  const handleSegmentConfirm = useCallback(async (blob: Blob, generateTexture: boolean, params: { steps: number, guidance: number, octree_res: number, bas_relief: boolean, bas_relief_scale: number, enhancement_mode: string, integration_method: string, wk_lambda: number, wk_mu: number, mesh_upscale: boolean, mesh_upscale_level: number, auto_displacement: boolean, cadfit?: boolean, surface_finish?: boolean, surface_finish_options?: { version: 1; strength: number; detail: number }, advanced_pbr?: boolean, semantic_materials?: boolean, model_version?: string }) => {
    const { session, project, setState, setGenerationProgress, isGeneratingRef, meshEpochRef, activeMeshJobRef, meshRequestRef } = projectSessions.capture();
    if (isGeneratingRef.current) return;
    companionWorkspace.assertReviewed();
    params = { ...params, model_version: useDevStore.getState().legacyGeneration ? params.model_version || '2.1' : '2.1' };
    isGeneratingRef.current = true;
    const epoch = ++meshEpochRef.current;
    activeMeshJobRef.current = null;

    meshRequestRef.current = { sourceConceptId: project.getState().activeConceptId || undefined,
      generation: { ...params, generateTexture } };
    const cutoutUrl = URL.createObjectURL(blob);
    setState(prev => ({ ...prev, view: prev.view === 'viewport' ? 'viewport' : 'generating',
      legacyLaser: useDevStore.getState().legacyLaser,
      isRegenerating: prev.view === 'viewport', jobId: undefined, cutoutUrl }));
    setGenerationProgress(0);
    try {
      await projectSessions.acquire(session.id);
      const fd = new FormData();
      fd.append('image', blob, 'segmented.png');
      fd.append('generate_texture', String(generateTexture));
      fd.append('steps', String(params.steps));
      fd.append('guidance', String(params.guidance));
      fd.append('octree_res', String(params.octree_res));
      fd.append('bas_relief', String(params.bas_relief));
      fd.append('bas_relief_scale', String(params.bas_relief_scale));
      fd.append('enhancement_mode', params.enhancement_mode);
      fd.append('integration_method', params.integration_method);
      fd.append('wk_lambda', String(params.wk_lambda));
      fd.append('wk_mu', String(params.wk_mu));
      fd.append('mesh_upscale', String(params.mesh_upscale));
      fd.append('mesh_upscale_level', String(params.mesh_upscale_level));
      fd.append('auto_displacement', String(params.auto_displacement));
      fd.append('cadfit', String(params.cadfit ?? false));
      fd.append('surface_finish', String(params.surface_finish ?? false));
      fd.append('surface_finish_options', JSON.stringify(params.surface_finish_options ?? {}));
      fd.append('advanced_pbr', String(params.advanced_pbr ?? false));
      fd.append('semantic_materials', String(params.semantic_materials ?? false));
      fd.append('model_version', params.model_version || '2.1');

      companionWorkspace.beginSubmission();
      const res = await projectSessions.submit(session.id, `${API}/generate`, { method: 'POST', body: fd });
      if (!res.ok) {
        if (res.status >= 400 && res.status < 500) companionWorkspace.confirmSubmission();
        let errMsg = `Generate error: ${res.statusText}`;
        try {
          const errData = await res.json();
          if (typeof errData.detail === 'string') errMsg = errData.detail;
          else if (errData.error) errMsg = errData.error;
        } catch { }
        throw new Error(errMsg);
      }
      const { job_id } = await res.json();
      if (typeof job_id !== 'string' || !job_id) throw new Error('Desktop returned no job ID. Check generation status before retrying.');
      companionWorkspace.confirmSubmission();
      if (epoch !== meshEpochRef.current) {
        if (job_id) fetch(`${API}/jobs/${job_id}/cancel`, { method: 'POST' }).catch(() => {});
        return;
      }
      activeMeshJobRef.current = job_id;
      setState(prev => ({ ...prev, jobId: job_id, generateTexture: Boolean(generateTexture || params.advanced_pbr || params.semantic_materials) }));
    } catch (err) {
      if (epoch !== meshEpochRef.current) return;
      isGeneratingRef.current = false;
      projectSessions.finish(session.id);
      setState(prev => ({ ...prev, error: err instanceof QueuedGenerationCancelled ? undefined : String(err), view: prev.isRegenerating ? 'viewport' : 'segment', isRegenerating: false }));
    }
  }, []);

  const handleGenerationComplete = useCallback(async (glbUrl: string, expectedJobId?: string, materialReport?: Record<string, any>) => {
    const origin = projectSessions.forJob(expectedJobId);
    if (!origin || origin.runtime.completing) return;
    const { session, project, setState, activeMeshJobRef, meshRequestRef, isGeneratingRef } = projectSessions.capture(origin.id);
    if (!expectedJobId || activeMeshJobRef.current !== expectedJobId) return;
    session.runtime.completing = true;
    const provenance = meshRequestRef.current;
    const generation = provenance?.generation;
    if (materialReport && generation) generation.material_report = materialReport;
    const material = materialReport?.semantic_materials;
    const surface = materialReport?.surface_finish;
    if (surface?.accepted && generation) generation.surface_document = true;
    if (surface?.requested && !surface.accepted) showToast({ type: 'error', title: 'Surface finish retained the original',
      message: surface.reason || 'The reconstruction did not pass geometry checks.' }, 12000);
    const materialFailure = materialReport?.texture_error ? `Geometry retained. Texture failed: ${materialReport.texture_error}` : material?.applied === false
      ? `Materials are missing: ${material.error || 'Material reconstruction did not complete'}. Open Materials and rebuild to retry without generating geometry again.`
      : undefined;
    if (material && material.applied === false) {
      showToast({ type: 'error', title: 'Materials could not be rebuilt',
        message: material.error || 'The completed geometry was preserved. Open Materials to review or retry.' }, 12000);
    } else if (material?.execution_mode === 'reference_reconstruction') {
      showToast({ type: 'info', title: 'Material proposal ready',
        message: 'Review the appearance and inferred surfaces in Materials.' }, 8000);
    }
    if (generation?.reconstruction_id && (generation?.pipeline === 'fusion-evidence-v1' ||
      generation?.pipeline === 'fusion-2.5-surface-transfer-v1')) {
      let activate = false;
      let message = 'Assembly not applied. Result review is unavailable.';
      try {
        const response = await fetch(`${API}/reconstruction/${encodeURIComponent(String(generation.reconstruction_id))}`, { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error('Reconstruction decision unavailable');
        const document = await response.json();
        const policy = fusionCompletionPolicy(document, generation.cached_fusion_only === true,
          generation.cached_fusion_action === 'use_candidate' ? 'use_candidate' : 'assemble');
        activate = policy.activate;
        message = policy.message;
      } catch { /* Preserve the active model when new decision metadata is unavailable. */ }
      if (activeMeshJobRef.current !== expectedJobId) return;
      if (message) showToast({ type: activate ? 'info' : 'error', title: activate ? 'Preserved surface' : 'Assembly not applied', message }, 10000);
      if (!activate) {
        activeMeshJobRef.current = null;
        isGeneratingRef.current = false;
        setState(prev => ({ ...prev, isRegenerating: false, jobId: undefined, error: message,
          fusionAttemptId: String(generation.reconstruction_id) }));
        projectSessions.finish(session.id);
        return;
      }
    }
    let size = 14 * 1024 * 1024;
    try {
      const head = await fetch(glbUrl, { method: 'HEAD', signal: AbortSignal.timeout(5000) });
      const len = head.headers.get('content-length');
      if (len) size = parseInt(len, 10);
    } catch {}

    if (activeMeshJobRef.current !== expectedJobId) return;
    if (surface?.accepted) {
      const originalUrl = `${API}/surfaces/${encodeURIComponent(expectedJobId)}/original`;
      project.getState().recordMeshVersion(originalUrl, undefined, undefined, undefined, undefined,
        { ...provenance, generation: { ...generation, surface_finish: false, surface_document: false, label: 'Original before surface finish' } });
      if (generation) generation.surface_original_mesh_id = project.getState().activeMeshId;
    }
    project.getState().recordMeshVersion(glbUrl, undefined, size, undefined, undefined, provenance || undefined);
    activeMeshJobRef.current = null;
    isGeneratingRef.current = false;
    setState(prev => ({ ...prev, view: 'viewport', glbUrl, isRegenerating: false, error: materialFailure }));
    projectSessions.finish(session.id);
    if (useProjectSessions.getState().activeId !== session.id) showToast({ type: 'success', title: 'Project ready', message: project.getState().projectName });

    // Immediately autodump RAM post generation
    setTimeout(() => {
      fetch('http://127.0.0.1:8765/memory/clean', { method: 'POST' }).catch(() => {});
    }, 1200);
  }, [showToast]);

  const handleMeshRegenerate = useCallback(async (sourceId: string) => {
    if (isGeneratingRef.current) return;
    const project = useProjectStore.getState();
    const source = project.conceptIterations.find(concept => concept.id === sourceId);
    if (!source) throw new Error('Select a source image first.');
    project.setActiveConceptId(sourceId);
    if (!source.maskBlob) {
      setState(prev => ({ ...prev, view: 'segment', imageUrl: source.url,
        imageFile: source.blob ? new File([source.blob], 'concept.png', { type: source.blob.type }) : prev.imageFile }));
      return;
    }
    const selectedMesh = project.meshVersions.find(mesh => mesh.id === project.activeMeshId);
    const settings = selectedMesh?.generation;
    if (!settings) throw new Error('Open the image editor to choose generation settings for this result.');
    await handleSegmentConfirm(source.maskBlob, Boolean(settings.generateTexture),
      settings as Parameters<typeof handleSegmentConfirm>[2]);
  }, [handleSegmentConfirm]);

  const handleGenerationError = useCallback((msg: string, expectedJobId?: string) => {
    const origin = projectSessions.forJob(expectedJobId);
    if (!origin || origin.runtime.completing) return;
    const { session, setState, activeMeshJobRef, isGeneratingRef, interruptedJobRef } = projectSessions.capture(origin.id);
    if (!expectedJobId || activeMeshJobRef.current !== expectedJobId) return;
    activeMeshJobRef.current = null;
    isGeneratingRef.current = false;

    const isConnLost = msg.toLowerCase().includes('connection') || msg.toLowerCase().includes('lost') || msg.toLowerCase().includes('terminated');
    if (isConnLost) {
      interruptedJobRef.current = {
        jobId: expectedJobId,
        timestamp: Date.now(),
      };
    }
    showToast({
      type: 'error',
      title: isConnLost ? 'Generation Interrupted' : 'Generation Error',
      message: isConnLost
        ? 'Connection to generation server was lost mid-progress. The watchdog is restarting the server...'
        : msg,
    }, 8000);
    setState(prev => ({ ...prev, error: msg, isRegenerating: false, isSubmittingMulti: false,
      view: prev.isRegenerating ? 'viewport' : prev.multiFiles ? 'multi' : prev.imageFile ? 'segment' : 'drop' }));
    projectSessions.finish(session.id);
    fetch('http://127.0.0.1:8765/memory/clean', { method: 'POST' }).catch(() => {});
  }, [showToast]);

  const resetWorkspace = useCallback(() => {
    if (projectSessions.active()?.status !== 'idle') return;
    projectSessions.clearBatch();
    setPhotogrammetrySelected(false);
    clearActiveBatchGroup();
    setBatchReviewOpen(false);
    setBatchSelected(false);
    setCookieCutterOpen(false);
    setCookieCutterSession(null);
    setCookieCutterSelected(false);
    setCookieCutterStagedFiles([]);
    setCookieCutterInput(undefined);
    companionWorkspace.clearSubmissionGuard();
    conceptEpochRef.current++;
    meshEpochRef.current++;
    const ownedJob = activeMeshJobRef.current;
    generationQueue.cancel(useProjectSessions.getState().activeId);
    activeMeshJobRef.current = null;
    if (ownedJob) fetch(`${API}/jobs/${ownedJob}/cancel`, { method: 'POST' }).catch(() => {});
    isGeneratingRef.current = false;
    interruptedJobRef.current = null;
    useProjectStore.getState().clearProjectSession();
    setState(prev => {
      if (prev.cutoutUrl) URL.revokeObjectURL(prev.cutoutUrl);
      return {
        view: 'drop',
        selectedModelId: prev.selectedModelId || localStorage.getItem('genie3d:selected_model') || 'flux2-klein-4b',
      };
    });
    setGenerationProgress(0);
  }, []);

  const prepareProjectSwitch = useCallback(async () => {
    const project = useProjectStore.getState();
    if (project.isSaving || project.isExporting || project.isCloseGuardOpen || isOpeningProject) return false;
    const origin = projectSessions.active();
    // Generation belongs to the session and can continue without its editor.
    if (origin?.status === 'idle' && !await runProjectNavigation(() => {})) {
      showToast({ type: 'info', title: 'Project kept open', message: useProjectExplorer.getState().error || 'Finish the current edit before switching projects.' });
      return false;
    }
    if (projectSessions.active()?.id !== origin?.id) return false;
    // Batch stages belong to the outgoing session. Keep their data so returning
    // to a queued viewport never produces an empty view.
    setBatchReviewOpen(false); setCookieCutterOpen(false);
    setCookieCutterSelected(false); setPhotogrammetrySelected(false);
    setCookieCutterStagedFiles([]); setCookieCutterInput(undefined); setCutterNavigation(null);
    companionWorkspace.clearSubmissionGuard();
    return true;
  }, [isOpeningProject, showToast]);
  const createNewProject = useCallback(async () => {
    if (!await prepareProjectSwitch()) return;
    projectSessions.create({ view: 'drop', selectedModelId: localStorage.getItem('genie3d:selected_model') || 'flux2-klein-4b' });
    setNewProjectChoiceOpen(false);
  }, [prepareProjectSwitch]);
  const handleNewEmptyScene = useCallback(() => {
    const startScratch = () => {
      useModelingStore.getState().resetSession(SCRATCH_SCENE_ID);
      useModelingStore.getState().setActiveSession(SCRATCH_SCENE_ID);
      useModelingStore.getState().setActiveTool('add_shape');
      setState(previous => ({
        ...previous,
        view: 'viewport',
        glbUrl: undefined,
        jobId: SCRATCH_SCENE_ID,
        error: undefined,
      }));
    };
    const existingScratch = useModelingStore.getState().sessions[SCRATCH_SCENE_ID];
    const hasUnsavedScratchNodes =
      state.view === 'viewport' &&
      state.jobId === SCRATCH_SCENE_ID &&
      Boolean(existingScratch && existingScratch.nodes.length > 0);
    if (hasUnsavedScratchNodes) {
      useGuidanceStore.getState().showSeriousNotice(createResetSceneSeriousNotice(startScratch));
      return;
    }
    startScratch();
  }, [setState, state.view, state.jobId]);

  const tutorialOrigin = useRef<string | null>(null);
  const [demoRun, setDemoRun] = useState(0);
  const launchTour = useCallback(async (interactive: boolean, source: TourSource = 'manual') => {
    const origin = projectSessions.active();
    if (!origin) return;
    if (origin.workspace.jobId === TUTORIAL_SCENE_ID && interactive) {
      // Replaying the guide on the open robot should keep practice edits, but
      // the first Sculpt click must enable the tool, even after a prior run.
      const modeling = useModelingStore.getState();
      if (modeling.activeSessionId === TUTORIAL_SCENE_ID) modeling.setActiveTool(null);
      useGuidanceStore.getState().startInteractiveTutorial(source);
      return;
    }
    const project = origin.project.getState();
    if (origin.workspace.view !== 'drop' || origin.status !== 'idle' || origin.batch.reviewOpen ||
        origin.batch.group || project.isDirty || project.projectFilePath || project.activeMeshId) {
      if (!await prepareProjectSwitch()) return;
      if (origin.workspace.jobId !== TUTORIAL_SCENE_ID) tutorialOrigin.current = origin.id;
      projectSessions.create({ view: 'drop', selectedModelId: origin.workspace.selectedModelId });
    }
    if (!interactive) {
      useGuidanceStore.getState().restartGuidedTour();
      return;
    }
    useGuidanceStore.getState().startInteractiveTutorial(source);
    // Help can reopen the sample before its exit animation finishes. A fresh
    // run needs a new canvas and sculpt history even when the GLB URL is unchanged.
    setDemoRun(run => run + 1);
    useModelingStore.getState().resetSession(TUTORIAL_SCENE_ID);
    useModelingStore.getState().setActiveSession(TUTORIAL_SCENE_ID);
    setState(previous => ({
      ...previous,
      view: 'viewport',
      glbUrl: '/tutorial/tutorial-model.glb',
      jobId: TUTORIAL_SCENE_ID,
      generateTexture: false,
      error: undefined,
    }));
  }, [setState, prepareProjectSwitch]);

  const handleExitTutorialModel = useCallback(() => {
    useGuidanceStore.getState().exitInteractiveTutorial();
    if (projectSessions.active()?.workspace.jobId !== TUTORIAL_SCENE_ID) return;
    setState(previous => ({
      ...previous,
      view: 'drop',
      glbUrl: undefined,
      jobId: undefined,
    }));
    if (tutorialOrigin.current) projectSessions.activate(tutorialOrigin.current);
    tutorialOrigin.current = null;
  }, [setState]);

  React.useEffect(() => {
    const onOpenTutorial = () => void launchTour(true);
    const onRestartTour = () => void launchTour(false);
    window.addEventListener('genie:restart-tour', onRestartTour);
    const onNewEmptyScene = () => handleNewEmptyScene();
    window.addEventListener('genie:open-tutorial-model', onOpenTutorial);
    window.addEventListener('genie:new-empty-scene', onNewEmptyScene);
    return () => {
      window.removeEventListener('genie:open-tutorial-model', onOpenTutorial);
      window.removeEventListener('genie:restart-tour', onRestartTour);
      window.removeEventListener('genie:new-empty-scene', onNewEmptyScene);
    };
  }, [launchTour, handleNewEmptyScene]);
  const handleStartNew = useCallback(() => {
    if (useProjectStore.getState().isSaving) {
      setState(previous => ({ ...previous, error: 'Wait for the project to finish saving.' }));
      return;
    }
    if (useProjectSessions.getState().sessions.some(session => session.status !== 'idle')) setNewProjectChoiceOpen(true);
    else void createNewProject();
  }, [createNewProject]);
  const switchProjectSession = useCallback(async (id: string) => {
    if (id === useProjectSessions.getState().activeId || !await prepareProjectSwitch()) return;
    projectSessions.activate(id);
  }, [prepareProjectSwitch]);
  React.useEffect(() => {
    const select = (event: Event) => { void switchProjectSession((event as CustomEvent<string>).detail); };
    window.addEventListener('genie:open-project-session', select);
    return () => window.removeEventListener('genie:open-project-session', select);
  }, [switchProjectSession]);

  const openBatchGroupItem = useCallback(async (detail: { groupId: string; itemId?: string; projectPath?: string; status?: string; phase?: string }) => {
    if (!detail.groupId) return;
    const origin = projectSessions.active();
    if (!origin) return;
    const documentId = origin.project.getState().documentSessionId;
    const request = ++batchOpenRequestRef.current;
    try {
      const group = await batchRequest<BatchGroup>(`/${encodeURIComponent(detail.groupId)}?offset=0&limit=200`);
      if (request !== batchOpenRequestRef.current || projectSessions.active()?.id !== origin.id || useProjectStore.getState().documentSessionId !== documentId) return;
      const owner = useProjectSessions.getState().sessions.find(session => session.workspace.batchGroupId === group.id || session.batch.group?.id === group.id || session.batch.reviewDraft?.groupId === group.id);
      if (owner?.id !== origin.id) {
        if (!await prepareProjectSwitch()) return;
        if (owner) projectSessions.activate(owner.id);
        else {
          const created = projectSessions.create({ view: 'drop', batchGroupId: group.id });
          created.project.getState().setProjectName(group.name);
        }
      }
      projectSessions.updateActive(previous => ({ ...previous, batchGroupId: group.id }));
      const items = group.items || [];
      const target = (detail.itemId ? items.find(item => item.id === detail.itemId) : undefined)
        ?? selectActiveBatchJob(items, null)
        ?? items[0]
        ?? null;
      setCookieCutterSelected(false);
      setPhotogrammetrySelected(false);
      setCookieCutterOpen(false);
      setNavigationOpen(false);
      setActiveBatchGroup(group);
      setActiveBatchItemId(target?.id ?? null);
      setBatchFocusItemId(target?.id ?? null);
      setBatchSelected(true);
      if (shouldOpenBatchItemInViewport(group, target)) {
        setBatchReviewOpen(false);
        loadedBatchItemKeyRef.current = '';
        loadingBatchItemKeyRef.current = '';
        setState(previous => ({ ...previous, view: 'viewport', glbUrl: undefined, error: undefined }));
      } else {
        setBatchReviewDraft(hydrateBatchReviewDraft(group, target?.id ?? null));
        setBatchReviewOpen(true);
      }
    } catch (reason) {
      if (projectSessions.active()?.id === origin.id && request === batchOpenRequestRef.current) setState(previous => ({ ...previous, error: reason instanceof Error ? reason.message : String(reason) }));
    }
  }, [prepareProjectSwitch]);
  React.useEffect(() => {
    const onOpenGroupItem = (event: Event) => {
      const detail = (event as CustomEvent<{ groupId: string; itemId?: string; projectPath?: string; status?: string; phase?: string }>).detail;
      if (detail?.groupId) void openBatchGroupItem(detail);
    };
    const onOpenBatch = (event: Event) => {
      const groupId = (event as CustomEvent<string | undefined>).detail;
      if (groupId) void openBatchGroupItem({ groupId });
    };
    window.addEventListener('genie:open-group-item', onOpenGroupItem);
    window.addEventListener('genie:open-batch', onOpenBatch);
    return () => {
      window.removeEventListener('genie:open-group-item', onOpenGroupItem);
      window.removeEventListener('genie:open-batch', onOpenBatch);
    };
  }, [openBatchGroupItem]);
  const openCookieCutter = useCallback((input?: CutterInput) => {
    const project = useProjectStore.getState();
    if (!input && project.cutterProject) { setCookieCutterSession(project.documentSessionId); setCookieCutterOpen(true); return; }
    void project.requestAction('Save changes before starting a cookie cutter project?', () => {
      resetWorkspace();
      setCookieCutterSession(useProjectStore.getState().documentSessionId);
      setCookieCutterInput(input);
      setCookieCutterOpen(true);
    });
  }, [resetWorkspace]);

  const requestOpenProject = useCallback(() => {
    if (projectSessions.active()?.status !== 'idle' || isGeneratingRef.current || isOpeningProject) {
      setState(previous => ({ ...previous, error: 'Finish or cancel the current operation before opening a project.' }));
      return;
    }
    const open = () => projectInputRef.current?.click();
    const project = useProjectStore.getState();
    void project.requestAction('Open another project?', open);
  }, [isOpeningProject]);

  const resolveProjectMultiFiles = async (
    project: ReturnType<typeof useProjectStore.getState>,
    activeMesh?: (ReturnType<typeof useProjectStore.getState>)['meshVersions'][0]
  ): Promise<File[]> => {
    if (project.multiFiles && project.multiFiles.length > 0) {
      return project.multiFiles;
    }

    const reconId = activeMesh?.generation?.reconstruction_id as string | undefined;
    if (reconId) {
      try {
        const reconRes = await fetch(`${API}/reconstruction/${encodeURIComponent(reconId)}`);
        if (reconRes.ok) {
          const reconData = await reconRes.json();
          if (Array.isArray(reconData.sources) && reconData.sources.length > 0) {
            const fetched: File[] = [];
            for (const s of reconData.sources) {
              const assetRes = await fetch(`${API}/reconstruction/${encodeURIComponent(reconId)}/asset/${encodeURIComponent(s.image)}`);
              if (assetRes.ok) {
                const blob = await assetRes.blob();
                fetched.push(new File([blob], s.image, { type: blob.type || 'image/png' }));
              }
            }
            if (fetched.length > 0) return fetched;
          }
        }
      } catch {}
    }

    const expectedCount = Number(activeMesh?.generation?.input_count) || 0;
    if (expectedCount > 1) {
      try {
        const libRes = await fetch(`${API}/project/library/media/list`);
        if (libRes.ok) {
          const libData = await libRes.json();
          const items: Array<{ id: string; name: string; url: string }> = libData.items || [];
          const photoItems = items.filter(it => !it.name.includes('_concept_') && !it.name.endsWith('_source.png') && !it.name.includes('_mask'));

          const match = project.projectName.match(/^(.*?)(\d+)$/);
          if (match) {
            const stemPrefix = match[1];
            const seqPattern = new RegExp(`^${stemPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\d+`, 'i');
            const matched = photoItems.filter(it => seqPattern.test(it.name.replace(/\.[^/.]+$/, '')));
            if (matched.length >= expectedCount) {
              matched.sort((a, b) => a.name.localeCompare(b.name));
              const slice = matched.slice(0, expectedCount);
              const fetched = await Promise.all(slice.map(async item => {
                const res = await fetch(item.url);
                return new File([await res.blob()], item.name, { type: 'image/jpeg' });
              }));
              if (fetched.length === expectedCount) return fetched;
            }
          }
        }
      } catch {}
    }

    if (project.sourceAsset?.blob) {
      return [new File([project.sourceAsset.blob], `${project.projectName}_original.png`, { type: project.sourceAsset.blob.type || 'image/png' })];
    }

    return [];
  };

  const openProjectFile = async (file: File, savedPath?: string, options?: { keepBatchGroup?: boolean }) => {
    if (isOpeningProject || projectSessions.active()?.status !== 'idle' || isGeneratingRef.current) return;
    setIsOpeningProject(true);
    try {
      await useProjectStore.getState().importProject(file);
      if (savedPath) {
        const importedName = useProjectStore.getState().projectName.trim();
        const fallbackName = file.name.replace(/\.genie3d$/i, '');
        const resolvedName = importedName && !/^untitled(\s+project)?$/i.test(importedName)
          ? importedName
          : fallbackName;
        const isGroupChild = /[\\/]Groups[\\/]/i.test(savedPath);
        useProjectStore.setState({
          projectFilePath: savedPath,
          projectName: resolvedName,
          projectPath: savedPath.replace(/[\\/][^\\/]+$/, ''),
          isCustomName: true,
        });
        if (!isGroupChild) {
          useProjectLibraryStore.getState().remember(savedPath);
        }
      }
      meshEpochRef.current++;
      activeMeshJobRef.current = null;
      const project = useProjectStore.getState();
      setCookieCutterInput(undefined);
      setBatchReviewOpen(false);
      if (!options?.keepBatchGroup) {
        clearActiveBatchGroup();
        projectSessions.clearBatch();
        setBatchSelected(false);
      }
      setPhotogrammetrySelected(!project.cutterProject && (project.multiFiles?.length ?? 0) > 1);
      setCookieCutterSession(project.cutterProject ? project.documentSessionId : null);
      setCookieCutterOpen(!!project.cutterProject);
      if (project.cutterProject) { setState({ view: 'drop' }); return; }
      const concept = project.conceptIterations.find(item => item.id === project.activeConceptId);
      const mesh = project.meshVersions.find(item => item.id === project.activeMeshId);
      const isMulti = Boolean(
        (project.multiFiles && project.multiFiles.length > 0) ||
        (mesh?.generation?.input_count && Number(mesh.generation.input_count) > 1) ||
        mesh?.generation?.reconstruction_id ||
        (project.conceptIterations.length === 0 && mesh)
      );

      if (isMulti) {
        const resolved = await resolveProjectMultiFiles(project, mesh);
        project.setMultiFiles(resolved, { restored: true });
        setState({
          view: mesh ? 'viewport' : 'multi',
          glbUrl: mesh?.glbUrl,
          generateTexture: Boolean(mesh?.generation?.generateTexture),
          multiFiles: resolved,
          imageFile: undefined,
          imageUrl: undefined,
          prompt: undefined,
          selectedModelId: (mesh?.generation?.model_id as string) || 'da3-base',
        });
      } else {
        const image = concept?.blob || project.sourceAsset?.blob;
        setState({
          view: mesh ? 'viewport' : concept ? 'segment' : 'drop',
          glbUrl: mesh?.glbUrl,
          generateTexture: Boolean(mesh?.generation?.generateTexture),
          imageFile: image ? new File([image], 'project-image.png', { type: image.type }) : undefined,
          imageUrl: concept?.url || project.sourceAsset?.url,
          prompt: concept?.prompt || project.sourceAsset?.prompt,
          multiFiles: undefined,
        });
      }
    } catch (error) {
      setState(previous => ({ ...previous, error: error instanceof Error ? error.message : String(error) }));
    } finally { setIsOpeningProject(false); }
  };

  const openSavedProject = async (path: string, options?: { keepBatchGroup?: boolean; skipDirtyPrompt?: boolean }) => {
    const existing = useProjectSessions.getState().sessions.find(session => session.project.getState().projectFilePath.toLowerCase() === path.toLowerCase());
    if (existing && !options?.keepBatchGroup) {
      if (existing.id !== useProjectSessions.getState().activeId) {
        await switchProjectSession(existing.id);
        if (useProjectSessions.getState().activeId !== existing.id) throw new Error('The current editor could not be preserved.');
      } else {
        const project = existing.project.getState();
        const mesh = project.meshVersions.find(item => item.id === project.activeMeshId);
        if (mesh) {
          setState(previous => ({
            ...previous,
            view: 'viewport',
            glbUrl: mesh.editedUrl || mesh.glbUrl,
            generateTexture: Boolean(mesh.generation?.generate_texture ?? mesh.generation?.generateTexture),
            error: undefined,
          }));
        }
      }
      return;
    }
    if (isOpeningProject || projectSessions.active()?.status !== 'idle' || isGeneratingRef.current || state.isGeneratingConcept || useProjectStore.getState().isSaving) throw new Error('Finish the current operation before opening another project.');
    let opened = false;
    const originId = useProjectSessions.getState().activeId;
    const originDocument = useProjectStore.getState().documentSessionId;
    const load = async () => {
      const response = await fetch(`${API}/project/library/file?path=${encodeURIComponent(path)}`);
      if (!response.ok) throw new Error('Saved project is missing or cannot be read.');
      const blob = await response.blob();
      if (useProjectSessions.getState().activeId !== originId || useProjectStore.getState().documentSessionId !== originDocument) throw new Error('The active project changed before loading completed.');
      await openProjectFile(new File([blob], path.split(/[\\/]/).pop()!), path, options);
      opened = useProjectStore.getState().projectFilePath === path;
    };
    const accepted = options?.skipDirtyPrompt
      ? (await load(), true)
      : await useProjectStore.getState().requestAction('Save changes before opening another project?', load);
    if (!accepted || !opened) throw new Error('Desktop did not open the project. Resolve any save prompt on the desktop.');
  };
  React.useEffect(() => {
    if (batchReviewOpen || state.view !== 'viewport' || !activeBatchGroup) return;
    const ownerId = activeSession.id;
    const item = selectActiveBatchJob(activeBatchGroup.items || [], activeBatchItemId);
    if (!item || item.status !== 'SUCCEEDED' || !item.result?.project) return;
    const key = `${activeBatchGroup.id}:${item.id}:${item.attempt}:${item.result.project}`;
    if (loadedBatchItemKeyRef.current === key || loadingBatchItemKeyRef.current === key) return;
    const path = childProjectPath(activeBatchGroup, item);
    if (!path) return;
    loadingBatchItemKeyRef.current = key;
    const skipDirtyPrompt = !state.glbUrl;
    void openSavedProject(path, { keepBatchGroup: true, skipDirtyPrompt })
      .then(() => {
        if (useProjectSessions.getState().activeId === ownerId) loadedBatchItemKeyRef.current = key;
      })
      .catch(error => {
        if (useProjectSessions.getState().activeId === ownerId) setState(previous => ({ ...previous, error: error instanceof Error ? error.message : String(error) }));
      })
      .finally(() => {
        if (loadingBatchItemKeyRef.current === key) loadingBatchItemKeyRef.current = '';
      });
  }, [activeBatchGroup, activeBatchItemId, batchReviewOpen, state.view, state.glbUrl, activeSession.id]);
  React.useEffect(() => {
    const unregisterOpen = companionWorkspace.setProjectOpen(async pathOrId => {
      if (useProjectStore.getState().isDirty) {
        throw new Error('Desktop has unsaved changes. Save or discard them on desktop before opening another project.');
      }
      const projects = useProjectLibraryStore.getState().projects;
      const matched = projects.find(p => p.path === pathOrId || p.id === pathOrId || p.path.toLowerCase() === pathOrId.toLowerCase());
      const resolvedPath = matched?.path ?? pathOrId;
      await openSavedProject(resolvedPath, { skipDirtyPrompt: true });
    });
    const unregisterList = companionWorkspace.setProjectList(async ({ offset, limit, query }) => {
      const lib = useProjectLibraryStore.getState();
      if (lib.projects.length === 0) {
        await lib.refresh().catch(() => {});
      }
      const latestLib = useProjectLibraryStore.getState();
      const projectState = useProjectStore.getState();
      const currentPath = projectState.projectFilePath || '';
      const q = query?.toLowerCase();
      const all: WorkspaceProjectSummary[] = [];
      if (!currentPath && (projectState.meshVersions.length > 0 || projectState.conceptIterations.length > 0 || projectState.sourceAsset)) {
        all.push({
          id: 'active-unsaved',
          name: projectState.projectName || 'Untitled Project',
          updatedAt: new Date().toISOString(),
          photoCount: projectState.multiFiles?.length ?? (projectState.sourceAsset ? 1 : 0),
          hasPreview3d: projectState.meshVersions.length > 0,
          isActive: true,
        });
      }
      for (const proj of latestLib.projects) {
        if (proj.kind === 'group') continue;
        all.push({
          id: proj.path,
          name: proj.name,
          updatedAt: new Date(proj.modifiedAt || Date.now()).toISOString(),
          photoCount: proj.itemCount ?? 0,
          hasPreview3d: true,
          isActive: Boolean(currentPath && proj.path.toLowerCase() === currentPath.toLowerCase()),
          ...(proj.thumbnailUrl ? { thumbnailAsset: companionWorkspace.preview(`proj:${proj.id}:${proj.modifiedAt}`, proj.thumbnailUrl) } : {}),
        });
      }
      const filtered = q ? all.filter(item => item.name.toLowerCase().includes(q)) : all;
      const sliced = filtered.slice(offset, offset + limit);
      return {
        projects: sliced,
        total: filtered.length,
        offset,
        limit,
        hasMore: offset + sliced.length < filtered.length,
      };
    });
    const unregisterCreate = companionWorkspace.setProjectCreate(async ({ name }) => {
      if (useProjectStore.getState().isDirty) {
        throw new Error('Desktop has unsaved changes. Save or discard them on desktop before creating a new project.');
      }
      await createNewProject();
      if (name) {
        useProjectStore.getState().setProjectName(name, true);
      }
    });
    const unregisterMedia = companionWorkspace.setMediaList(async ({ offset, limit, kind, query }) => {
      const mediaStore = useMediaLibraryStore.getState();
      if (mediaStore.items.length === 0) {
        await mediaStore.refresh().catch(() => {});
      }
      const latestMedia = useMediaLibraryStore.getState();
      const projectState = useProjectStore.getState();
      const all: WorkspaceMediaItem[] = [];
      if (!kind || kind === 'all' || kind === 'image') {
        for (const item of latestMedia.items) {
          all.push({
            id: item.id,
            name: item.name,
            kind: 'image',
            createdAt: new Date(item.modifiedAt || Date.now()).toISOString(),
            size: item.size,
            preview: companionWorkspace.preview(`media:${item.id}:${item.modifiedAt}`, item.url || mediaLibraryFileUrl(item.name)),
          });
        }
      }
      if (!kind || kind === 'all' || kind === 'concept') {
        for (const concept of projectState.conceptIterations) {
          all.push({
            id: concept.id,
            name: concept.prompt || 'Concept',
            kind: 'concept',
            createdAt: new Date(concept.timestamp || Date.now()).toISOString(),
            size: concept.byteSize,
            selected: concept.id === projectState.activeConceptId,
            ...(concept.url ? { preview: companionWorkspace.preview(`concept:${concept.id}`, concept.url) } : {}),
          });
        }
      }
      if (!kind || kind === 'all' || kind === 'mesh') {
        for (const mesh of projectState.meshVersions) {
          all.push({
            id: mesh.id,
            name: mesh.label,
            kind: 'mesh',
            createdAt: new Date(mesh.timestamp || Date.now()).toISOString(),
            size: mesh.byteSize,
            selected: mesh.id === projectState.activeMeshId,
            ...(mesh.previewUrl ? { preview: companionWorkspace.preview(`mesh:${mesh.id}`, mesh.previewUrl) } : {}),
          });
        }
      }
      const q = query?.toLowerCase();
      const filtered = q ? all.filter(item => item.name.toLowerCase().includes(q)) : all;
      const sliced = filtered.slice(offset, offset + limit);
      return {
        items: sliced,
        total: filtered.length,
        offset,
        limit,
        hasMore: offset + sliced.length < filtered.length,
      };
    });
    return () => {
      unregisterOpen();
      unregisterList();
      unregisterCreate();
      unregisterMedia();
    };
  });
  React.useEffect(() => registerDocumentProjectOpener(openSavedProject));
  React.useEffect(() => {
    const openSaved = (event: Event) => {
      const path = (event as CustomEvent<string>).detail;
      void openSavedProject(path).catch(error => setState(previous => ({ ...previous, error: String(error) })));
    };
    const reset = () => resetWorkspace();
    window.addEventListener('genie:open-saved-project', openSaved);
    window.addEventListener('genie:project-deleted', reset);
    return () => {
      window.removeEventListener('genie:open-saved-project', openSaved);
      window.removeEventListener('genie:project-deleted', reset);
    };
  });

  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setNavigationOpen(prev => !prev);
      } else if (e.ctrlKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        handleStartNew();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleStartNew]);

  React.useEffect(() => {
    if (!isTauri()) {
      const handleBeforeUnload = (e: BeforeUnloadEvent) => {
        if (projectSessions.hasProtectedWork()) {
          e.preventDefault();
          e.returnValue = '';
        }
      };
      window.addEventListener('beforeunload', handleBeforeUnload);
      return () => window.removeEventListener('beforeunload', handleBeforeUnload);
    }

    // Keep Rust informed of project dirty state for instant taskbar close handling
    let lastProtected: boolean | undefined;
    const updateProtected = () => {
      const dirty = projectSessions.hasProtectedWork();
      if (dirty !== lastProtected) { lastProtected = dirty; void invoke('set_project_dirty', { dirty }).catch(() => {}); }
    };
    const unsubDirty = useProjectSessions.subscribe(updateProtected);
    updateProtected();

    let unlisten: (() => void) | undefined;
    void listen('window-close-requested', async () => {
      const doExit = async () => {
        beginShutdown();
        try {
          await invoke('exit_app');
        } catch (err) {
          console.warn('exit_app invoke error:', err);
        }
      };

      await invoke('restore_and_focus_window').catch(() => {});
      if (useProjectStore.getState().isCloseGuardOpen || useProjectStore.getState().isSaving) return;
      if (await reviewProjectSessionsBeforeClose()) await doExit();
    }).then(fn => {
      unlisten = fn;
    });

    return () => {
      unsubDirty();
      if (unlisten) unlisten();
    };
  }, []);

  const explorerBlockedReason = state.view === 'generating' || state.view === 'reference' || state.isGeneratingConcept || state.isRegenerating || state.isSubmittingMulti
    ? 'Finish the current operation before navigating. You can still browse the project.' : '';
  const navigateExplorer = async (target: ExplorerTarget) => {
    if (explorerBlockedReason || isGeneratingRef.current || isOpeningProject || useProjectStore.getState().isSaving) return false;
    return runProjectNavigation(() => {
      const project = useProjectStore.getState();
      if (target.kind === 'cutter-view') {
        if (!project.cutterProject || !cutterNavigation) throw new Error('This cutter editor is not available.');
        if (target.mode === 'preview' && !cutterNavigation.canPreview) throw new Error('A valid cutter preview is not available yet.');
        cutterNavigation.show(target.mode);
        setCookieCutterOpen(true); setCookieCutterSession(project.documentSessionId);
        setState(prev => ({ ...prev, view: 'drop', error: undefined }));
      } else if (target.kind === 'mesh') {
        const mesh = project.meshVersions.find(item => item.id === target.id);
        if (!mesh) throw new Error('This model version is unavailable.');
        project.setActiveMeshId(mesh.id);
        setState(prev => ({ ...prev, view: 'viewport', glbUrl: mesh.glbUrl,
          generateTexture: Boolean(mesh.generation?.generate_texture ?? mesh.generation?.generateTexture), error: undefined }));
      } else if (target.kind === 'concept' || target.kind === 'mask') {
        if (!project.conceptIterations.some(item => item.id === target.id)) throw new Error('This image version is unavailable.');
        project.setActiveConceptId(target.id);
        setState(prev => ({ ...prev, view: 'segment', explorerTarget: target, error: undefined }));
      } else if (target.kind === 'export') project.openHub('save_project');
      else {
        if (target.kind === 'source' && !projectSources(project)[target.index]) throw new Error('This source image is unavailable.');
        if (target.kind === 'cutter-source' && !project.cutterProject?.images[target.role]) throw new Error('This cutter source is unavailable.');
        setCookieCutterOpen(false);
        setState(prev => ({ ...prev, view: 'project-asset', explorerTarget: target, error: undefined }));
      }
    });
  };
  const explorerCurrent: ExplorerTarget | null = cookieCutterOpen && state.view !== 'project-asset' ? { kind: 'cutter-view', mode: cutterNavigation?.preview ? 'preview' : cutterNavigation?.details ? 'details' : 'outline' }
    : state.view === 'viewport' && explorerMesh ? { kind: 'mesh', id: explorerMesh }
    : state.view === 'segment' && explorerProject ? { kind: state.explorerTarget?.kind === 'mask' ? 'mask' : 'concept', id: explorerProject }
      : state.view === 'project-asset' ? state.explorerTarget || null : null;
  const navigationProject = useProjectStore(s => s.projectFilePath);
  const navigationSession = useProjectStore(s => s.documentSessionId);
  React.useEffect(() => {
    if (!navigationProject) return;
    const upgrade = (document: import('./features/documents/core').DocumentRef) => document.source.provider === 'project' && document.source.session === navigationSession && !document.source.project
      ? { ...document, source: { ...document.source, project: navigationProject } } : document;
    useDocumentDock.setState(current => ({ tabs: current.tabs.map(upgrade), closed: current.closed.map(upgrade) }));
  }, [navigationProject, navigationSession]);
  const stageProject = useProjectStore();
  const isMultiStage = Boolean(stageProject.multiFiles?.length || state.multiFiles?.length
    || stageProject.meshVersions.some(mesh => (Number(mesh.generation?.input_count) || 0) > 1 || mesh.generation?.reconstruction_id));
  const cutterActive = Boolean((cookieCutterOpen && cookieCutterSession === navigationSession) || (cutterProject && isHubOpen));
  const currentStage: ProjectStage = batchReviewOpen ? 'batch-review'
    : cutterActive ? cutterNavigation?.preview ? 'cutter-preview' : 'cutter'
      : state.view === 'viewport' ? activeBatchGroup ? 'batch-queue' : 'model' : state.view === 'multi' ? 'photos' : state.view === 'segment' ? 'image' : 'composer';
  const sideView = isHubOpen || state.view === 'project-asset';
  React.useLayoutEffect(() => { if (!sideView) setStageOwner(currentStage); }, [sideView, currentStage]);
  const stageContext: StageContext = {
    kind: batchReviewOpen || batchSelected ? 'batch' : cutterProject || cookieCutterOpen ? 'cutter' : isMultiStage || photogrammetrySelected ? 'multi' : 'single',
    current: currentStage, sideView, owner: stageOwner,
    preparation: cutterProject ? Boolean(cutterNavigation) : isMultiStage ? Boolean(stageProject.multiFiles?.length || state.multiFiles?.length)
      : Boolean(stageProject.activeConceptId || (state.imageFile && state.imageUrl)),
    result: cutterProject ? Boolean(cutterNavigation?.canPreview) : Boolean(stageProject.activeMeshId),
    review: Boolean(batchReviewDraft && (batchReviewDraft.groupId || (batchReviewDraft.kind === 'images' && batchReviewCount(batchReviewDraft)))), queue: Boolean(batchGroupId || batchReviewDraft?.groupId),
    blocked: explorerBlockedReason || editorBlocked || (cutterActive ? cutterNavigation?.blocked : '')
      || (isOpeningProject || stageProject.isSaving || stageProject.isExporting || stageProject.isCloseGuardOpen || stageProject.actionPending || editorNavigating ? 'Finish the current operation before navigating.' : ''),
  };
  const navigateStage = async (target: ProjectStage) => {
    const project = useProjectStore.getState();
    const originId = useProjectSessions.getState().activeId;
    if (originId !== activeSession.id) throw new Error('The active project changed before navigation started.');
    if (stageContext.blocked || isGeneratingRef.current) throw new Error(stageContext.blocked || 'Finish the current operation before navigating.');
    const concept = project.conceptIterations.find(item => item.id === project.activeConceptId);
    let mesh = project.meshVersions.find(item => item.id === project.activeMeshId);
    const photos = project.multiFiles?.length ? project.multiFiles : state.multiFiles;
    const queue = batchGroupId || batchDraftRef.current?.groupId;
    let queueGroup = activeBatchGroup;
    // Check before preservation/closing overlays. Failed destinations never
    // discard the current view or start work to manufacture a missing stage.
    if (target === 'image' && !concept && !(state.imageFile && state.imageUrl)) throw new Error('This image is unavailable.');
    if (target === 'photos' && !photos?.length) throw new Error('These source photos are unavailable.');
    if (target === 'model' && !mesh) throw new Error('This model is unavailable.');
    if ((target === 'cutter' || target === 'cutter-preview') && (!project.cutterProject || !cutterNavigation)) throw new Error('This cutter editor is unavailable.');
    if (target === 'cutter-preview' && !cutterNavigation?.canPreview) throw new Error('A valid cutter preview is not available yet.');
    if (target === 'batch-review' && !batchDraftRef.current) throw new Error('This batch review is unavailable.');
    if (target === 'batch-queue' && !queue) throw new Error('This batch queue is unavailable.');
    if (target === 'batch-queue' && queueGroup?.id !== queue) {
      queueGroup = await batchRequest<BatchGroup>(`/${encodeURIComponent(queue!)}?offset=0&limit=200`);
      if (queueGroup.id !== queue) throw new Error('This batch queue is unavailable.');
    }
    if (useProjectSessions.getState().activeId !== originId || useProjectStore.getState().documentSessionId !== project.documentSessionId) throw new Error('The active project changed before navigation completed.');
    if (!await runProjectNavigation(() => {
      const preserved = useProjectStore.getState();
      if (useProjectSessions.getState().activeId !== originId || preserved.documentSessionId !== project.documentSessionId) throw new Error('The active project changed before navigation completed.');
      if (target === 'model') {
        mesh = preserved.meshVersions.find(item => item.id === project.activeMeshId);
        if (!mesh) throw new Error('This model is unavailable.');
      }
      project.closeHub();
      if (batchReviewOpen && target !== 'batch-review') closeBatchReview();
      setCookieCutterOpen(target === 'cutter' || target === 'cutter-preview');
      if (target === 'cutter' || target === 'cutter-preview') {
        setCookieCutterSession(project.documentSessionId);
        setCookieCutterSelected(true); cutterNavigation!.show(target === 'cutter-preview' ? 'preview' : 'editor');
      }
      if (target === 'batch-review') { setBatchSelected(true); setBatchReviewOpen(true); }
      if (target === 'batch-queue') {
        setActiveBatchGroup(queueGroup);
        setActiveBatchItemId(selectActiveBatchJob(queueGroup?.items || [], null)?.id ?? null);
        setBatchSelected(true);
      }
      if (target === 'model') setState(previous => ({ ...previous, view: 'viewport', glbUrl: mesh!.editedUrl || mesh!.glbUrl,
        generateTexture: Boolean(mesh!.generation?.generate_texture ?? mesh!.generation?.generateTexture), error: undefined }));
      else if (target === 'batch-queue') setState(previous => ({ ...previous, view: 'viewport', error: undefined }));
      else if (target === 'image') setState(previous => ({ ...previous, view: 'segment', explorerTarget: concept ? { kind: 'concept', id: concept.id } : undefined,
        imageUrl: concept?.url || previous.imageUrl, imageFile: concept?.blob ? new File([concept.blob], 'concept.png', { type: concept.blob.type }) : previous.imageFile,
        prompt: concept?.prompt || previous.prompt, error: undefined }));
      else if (target === 'photos') setState(previous => ({ ...previous, view: 'multi', multiFiles: photos, error: undefined }));
      else setState(previous => ({ ...previous, view: 'drop', multiFiles: photos, error: undefined }));
    })) throw new Error(useProjectExplorer.getState().error || 'Could not preserve editor changes.');
    if (!sideView && (currentStage === 'image' || currentStage === 'model') && target !== 'model') {
      conceptEpochRef.current++;
      void fetch(`${API}/pipeline/unload`, { method: 'POST' }).catch(() => {});
    }
  };
  useProjectStages(stageContext, navigateStage, `${activeSession.id}:${navigationSession}`);
  // Keep the presentation fixed for each job even if the preference changes mid-run.
  const laserSource = state.view === 'generating' && state.legacyLaser ? state.cutoutUrl || state.imageUrl : undefined;
  const review = useReviewFade(activeSession.id, state.view, activeSession.status === 'queued', !laserSource);
  const showHold = activeSession.status === 'queued' && !review.holding;
  const fallbackExplorerToolbar = review.view === 'reference' || review.view === 'generating';
  // The cutter owns an editor while the underlying workspace still says "drop".
  const showExplorer = state.view !== 'drop' || cutterActive;

  const [remoteExport, setRemoteExport] = useState<{ meshId: string; revision: number; path: string } | null>(null);
  const [windowHiddenHeadless, setWindowHiddenHeadless] = useState(false);
  const liquid = useLiquidTransition(activeSession.id, state.jobId,
    state.view === 'generating' && !laserSource && activeSession.status !== 'queued' && !windowHiddenHeadless,
    state.view === 'viewport' && Boolean(state.glbUrl) && !windowHiddenHeadless && !activeBatchGroup);
  React.useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unHide: (() => void) | undefined;
    let unShow: (() => void) | undefined;
    void listen('window-hidden-headless', () => { if (!disposed) setWindowHiddenHeadless(true); }).then(fn => { if (disposed) fn(); else unHide = fn; });
    void listen('window-restored-from-tray', () => { if (!disposed) setWindowHiddenHeadless(false); }).then(fn => { if (disposed) fn(); else unShow = fn; });
    return () => { disposed = true; unHide?.(); unShow?.(); };
  }, []);
  const previewControllerRef = useRef<ViewportPreviewController | null>(null);
  const [previewEditState, setPreviewEditState] = useState<PreviewEditState>(DEFAULT_PREVIEW_EDIT_STATE);
  const [preview3dMeta, setPreview3dMetaState] = useState<Preview3DMetadata | undefined>(undefined);
  const preview3dMetaRef = useRef<Preview3DMetadata | undefined>(undefined);
  const setPreview3dMeta = useCallback((next: Preview3DMetadata | undefined | ((prev: Preview3DMetadata | undefined) => Preview3DMetadata | undefined)) => {
    setPreview3dMetaState(prev => {
      const resolved = typeof next === 'function' ? next(prev) : next;
      preview3dMetaRef.current = resolved;
      return resolved;
    });
  }, []);
  const previewRevisionRef = useRef(0);
  const previewEpochRef = useRef(0);
  const previewEditInFlightRef = useRef(false);
  const handledPreviewBlobRef = useRef<Blob | null>(null);
  const handlePreviewControllerReady = useCallback((controller: ViewportPreviewController | null) => {
    previewControllerRef.current = controller;
  }, []);

  const remoteProject = useProjectStore();
  const remoteJob = useWorkspaceJob(state.jobId);
  React.useLayoutEffect(() => companionWorkspace.setContext({ view: batchReviewOpen ? 'batch' : state.view, job: state.view === 'generating' || state.view === 'viewport' ? remoteJob : undefined, notice: remoteJob?.state === 'Unknown' ? 'Desktop job status is unavailable; work may still be running. Reconnecting to the backend.' : state.error }));
  React.useEffect(() => { if (state.view === 'viewport') void useProjectStore.getState().refreshSlicers(); }, [state.view]);
  const remoteResult = remoteProject.meshVersions.find(mesh => mesh.id === remoteProject.activeMeshId);
  const activePreviewMeshId = remoteResult?.id ?? null;
  const activePreviewSourceUrl = remoteResult ? (remoteResult.editedUrl || remoteResult.glbUrl) : undefined;

  React.useEffect(() => {
    setPreviewEditState(DEFAULT_PREVIEW_EDIT_STATE);
    previewRevisionRef.current = 0;
    handledPreviewBlobRef.current = null;
  }, [activePreviewMeshId]);

  React.useEffect(() => {
    if (state.view !== 'viewport' || !remoteResult || state.isRegenerating) {
      ++previewEpochRef.current;
      setPreview3dMeta(undefined);
      companionWorkspace.clearPreview3d();
      return;
    }
    if (
      previewEditInFlightRef.current ||
      (remoteResult.editedBlob && remoteResult.editedBlob === handledPreviewBlobRef.current)
    ) {
      return;
    }
    const epoch = ++previewEpochRef.current;
    const meshId = remoteResult.id;
    let cancelled = false;
    void (async () => {
      try {
        const blob = remoteResult.editedBlob
          || remoteResult.blob
          || (activePreviewSourceUrl
            ? await fetch(activePreviewSourceUrl).then(response => {
                if (!response.ok) throw new Error('Mesh preview source unavailable.');
                return response.blob();
              })
            : undefined);
        if (!blob || !blob.size || cancelled || epoch !== previewEpochRef.current) return;
        const built = await buildCompactPreview3d({
          id: meshId,
          revision: previewRevisionRef.current,
          editState: previewControllerRef.current?.getEditState() ?? previewEditState,
          sourceBlob: blob,
          apiBase: API,
        });
        if (cancelled || epoch !== previewEpochRef.current) return;
        const registered = await companionWorkspace.setPreview3d(
          built.meta,
          built.bytes,
          () => useProjectStore.getState().activeMeshId === meshId,
        );
        if (cancelled || epoch !== previewEpochRef.current) return;
        setPreview3dMeta(registered);
      } catch {
        // Preview generation failure must not block desktop viewport usage.
      }
    })();
    return () => { cancelled = true; };
  }, [state.view, state.isRegenerating, activePreviewMeshId, activePreviewSourceUrl]);

  const handleDesktopPreviewEditStateChange = useCallback((nextState: PreviewEditState) => {
    setPreviewEditState(nextState);
    setPreview3dMeta(current => {
      if (!current) return current;
      previewRevisionRef.current += 1;
      const updated: Preview3DMetadata = {
        ...current,
        revision: previewRevisionRef.current,
        editState: nextState,
      };
      try {
        return companionWorkspace.updatePreview3dMetadata(updated);
      } catch {
        return updated;
      }
    });
  }, []);

  useCompanionWorkspace(['drop', 'segment', 'multi'].includes(state.view) ? null : {
    authority: remoteProject.meshVersions,
    view: { project: remoteProject.projectName, mode: state.multiFiles?.length ? 'Multi-view reconstruction' : state.prompt ? 'Text to 3D' : 'Image to 3D',
      stage: state.view === 'viewport' ? 'Result' : state.view === 'generating' ? 'Generation' : state.view === 'multi' ? 'Multi-view review' : 'Desktop review',
      prompt: state.prompt || '',
      inputs: workspaceHistory(remoteProject.meshVersions, remoteProject.activeMeshId).map((mesh, order) => ({ id: mesh.id, name: mesh.label, selected: mesh.id === remoteProject.activeMeshId, order, role: 'result' as const,
        ...(mesh.previewUrl ? { preview: companionWorkspace.preview(`${mesh.id}:preview:${mesh.previewUrl}`, mesh.previewUrl) } : {}) })),
      fields: remoteResult ? [{ id: 'units', label: 'Export units', value: remoteProject.exportUnits, options: ['mm', 'cm', 'm', 'in'].map(id => ({ id, label: id })) },
        { id: 'repair', label: 'Repair mesh on export', value: remoteProject.repairMesh },
        { id: 'auto_level', label: 'Auto-level mesh', value: remoteProject.autoLevelMesh },
        { id: 'apply_transforms', label: 'Apply transforms', value: remoteProject.applyTransforms }] : [],
      actions: state.view === 'viewport' && remoteResult && !state.isRegenerating ? [
        { id: 'prepare_download', label: 'Prepare current GLB for phone download', enabled: !remoteProject.isExporting },
        { id: 'preview_edit', label: 'Edit 3D preview', enabled: Boolean(remoteResult && !state.isRegenerating && previewControllerRef.current) },
        ...['glb', 'stl', 'obj', '3mf', 'fbx', 'ply'].map(format => ({ id: `export:${format}`, label: `Save ${format.toUpperCase()} on desktop`, enabled: !remoteProject.isExporting })),
        ...remoteProject.meshVersions.filter(mesh => mesh.id !== remoteProject.activeMeshId).slice(-40).map(mesh => ({ id: `version:${mesh.id}`, label: `Select ${mesh.label}`, enabled: !remoteProject.isExporting })),
        ...remoteProject.slicers.filter(slicer => slicer.installed && slicer.path).map(slicer => ({ id: `slicer:${slicer.id}`, label: `Open in ${slicer.name} on desktop`, enabled: Boolean(remoteProject.exportResult && remoteExport?.meshId === remoteProject.activeMeshId && remoteExport?.revision === remoteProject.currentRevision && remoteExport?.path === remoteProject.exportResult.path && remoteProject.exportResult.format.toLowerCase() === slicer.preferred_format) && !remoteProject.isExporting, reason: 'Save an export on desktop first.' })),
        { id: 'review_mask', label: 'Review image and mask', enabled: Boolean(remoteProject.activeConceptId) },
      ] : (state.view === 'generating' || state.isRegenerating) && state.jobId ? [{ id: 'cancel_job', label: 'Request cancellation', enabled: Boolean(remoteJob && !['Completed', 'Failed', 'Cancelled', 'Cancelling'].includes(remoteJob.state)) }] : [],
      ...(state.view === 'viewport' && remoteResult && !state.isRegenerating && preview3dMeta ? { preview3d: preview3dMeta } : {}),
      notice: remoteProject.exportError || (remoteProject.isExporting ? remoteProject.exportStatusLabel : remoteProject.exportResult ? `Saved on desktop: ${remoteProject.exportResult.filename}` : state.view === 'multi' ? 'Review individual views and subject selection on desktop.' : '') },
    edit: (field, value) => {
      const store = useProjectStore.getState();
      if (store.isExporting) throw new Error('Wait for the current export.');
      if (field === 'units') store.setExportOption('exportUnits', value as 'mm' | 'cm' | 'm' | 'in');
      else if (field === 'repair') store.setExportOption('repairMesh', Boolean(value));
      else if (field === 'auto_level') store.setExportOption('autoLevelMesh', Boolean(value));
      else if (field === 'apply_transforms') store.setExportOption('applyTransforms', Boolean(value));
      else throw new Error('This setting is unavailable.');
    },
    act: async (action, value) => {
      const store = useProjectStore.getState();
      if (action === 'preview_edit') {
        const controller = previewControllerRef.current;
        if (!controller) throw new Error('Wait for the desktop 3D viewer to finish loading.');
        const payload = parsePreviewEditPayload(value);
        previewEditInFlightRef.current = true;
        try {
          const result = await controller.applyPreviewEdit(payload);
          setPreviewEditState(result.editState);
          previewRevisionRef.current += 1;
          const meshId = store.activeMeshId || 'preview';
          if (result.geometryChanged && result.exportedGlb) {
            handledPreviewBlobRef.current = result.exportedGlb;
            const buildEpoch = ++previewEpochRef.current;
            const built = await buildCompactPreview3d({
              id: meshId,
              revision: previewRevisionRef.current,
              editState: result.editState,
              sourceBlob: result.exportedGlb,
              apiBase: API,
            });
            if (buildEpoch !== previewEpochRef.current) return;
            const registered = await companionWorkspace.setPreview3d(
              built.meta,
              built.bytes,
              () => useProjectStore.getState().activeMeshId === meshId,
            );
            if (buildEpoch !== previewEpochRef.current) return;
            setPreview3dMeta(registered);
          } else if (preview3dMetaRef.current) {
            const updated = companionWorkspace.updatePreview3dMetadata({
              ...preview3dMetaRef.current,
              revision: previewRevisionRef.current,
              editState: result.editState,
            });
            setPreview3dMeta(updated);
          }
        } finally {
          previewEditInFlightRef.current = false;
        }
        return;
      }
      if (action === 'prepare_download') {
        const meshId = store.activeMeshId, revision = store.currentRevision;
        const selected = store.meshVersions.find(mesh => mesh.id === meshId);
        if (!selected) throw new Error('Select a desktop result first.');
        const blob = store.activeMeshBlobSupplier ? await store.activeMeshBlobSupplier() : selected.editedBlob || selected.blob || await fetch(selected.editedUrl || selected.glbUrl).then(response => { if (!response.ok) throw new Error('Result unavailable.'); return response.blob(); });
        if (!blob?.size) throw new Error('The current mesh is not ready for download.');
        await companionWorkspace.prepareDownload(blob, `${store.projectName}.glb`, () => useProjectStore.getState().activeMeshId === meshId && useProjectStore.getState().currentRevision === revision);
      }
      else if (action.startsWith('export:')) { const meshId = store.activeMeshId, revision = store.currentRevision; await store.runExport(action.slice(7)); const completed = useProjectStore.getState(); if (completed.exportError) throw new Error(completed.exportError); if (meshId && completed.exportResult && completed.activeMeshId === meshId && completed.currentRevision === revision) setRemoteExport({ meshId, revision, path: completed.exportResult.path }); }
      else if (action.startsWith('version:')) await companionWorkspace.navigateResult(action.slice(8));
      else if (action.startsWith('slicer:')) { store.setSelectedSlicer(action.slice(7)); await store.launchSlicerWithExport(); if (useProjectStore.getState().exportError) throw new Error(useProjectStore.getState().exportError!); }
      else if (action === 'review_mask') await companionWorkspace.navigateResult();
      else if (action === 'cancel_job' && state.jobId) {
        const response = await fetch(`${API}/jobs/${encodeURIComponent(state.jobId)}/cancel`, { method: 'POST' });
        if (!response.ok) throw new Error('Desktop could not accept cancellation. Refresh job status.');
        // The existing job stream owns its terminal state; cancellation acknowledgement is not completion.
      }
    },
  });

  // ── Render ────────────────────────────────────────────────────
  return (
    <RemotePairingProvider>
    <ProjectJobObservers onComplete={handleGenerationComplete} onError={handleGenerationError} />
    <ProjectGenerationControls open={newProjectChoiceOpen} onClose={() => setNewProjectChoiceOpen(false)} onCreate={() => { void createNewProject(); }} />
    <div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'transparent' }}>
      <TitleBar
        onStartNew={handleStartNew}
        onOpenProject={requestOpenProject}
        isIntro={isIntro}
        navigationOpen={isNavigationOpen}
        onToggleNavigation={toggleNavigation}
        onHoverNavigationEnter={handleHoverNavigationEnter}
        onHoverNavigationLeave={handleHoverNavigationLeave}
      />
      <input ref={projectInputRef} type="file" accept=".genie3d" style={{ display: 'none' }}
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void openProjectFile(file); }} />
      {isOpeningProject && !(state.view === 'viewport' && activeBatchGroup) && <div role="status" style={{ position: 'fixed', inset: 0, zIndex: 9000,
        background: '#080b12dd', display: 'grid', placeItems: 'center', color: 'white' }}>Opening project…</div>}
      <DevToolsModal />
      <SetupWizard />
      {!cutterProject && <SaveExportHub />}
      <CloseGuardModal />

      {/* Workspace Region: Clipping boundary between static TitleBar and static StatusBar */}
      <WorkspaceRevealShell open={isNavigationOpen} onOpenChange={setNavigationOpen}>
        <NavigationUnderlay onStartNew={handleStartNew} />

        <WorkspaceSurface className={documentLayout.className} style={documentLayout.style}>
          <DocumentDock />
          <DocumentNavigationControls />
          {batchReviewDraft && <BatchReviewWorkspace key={`${activeSession.id}:${batchReviewDraft.id}`} draft={batchReviewDraft} open={batchReviewOpen} onClose={closeBatchReview} onChange={changeBatchReview} onNotify={notifyBatch}
            initialGroup={activeBatchGroup} initialFocusItemId={batchFocusItemId} onStart3D={handleBatchStart3D} />}
          <div className={`project-explorer-layout${explorerOpen && showExplorer ? ' is-open' : ''}`} style={{ visibility: batchReviewOpen ? 'hidden' : undefined }} inert={batchReviewOpen} aria-hidden={batchReviewOpen || undefined}>
          {(fallbackExplorerToolbar || liquid.revealing) && <motion.header className="project-fallback-toolbar"
            style={{ opacity: liquid.opacity, zIndex: 151 }}>
            <ProjectExplorerToggle />
          </motion.header>}
          {showExplorer && <ProjectExplorer current={explorerCurrent} blockedReason={explorerBlockedReason} onNavigate={navigateExplorer} />}
          <div key={activeSession.id} className="project-workflow-content" inert={activeSession.status === 'queued'}
            style={{ top: state.view === 'reference' ? 49 : 0, visibility: showHold ? 'hidden' : undefined }}>
          <ViewportEditsBlocked value={isOpeningProject || activeSession.status === 'queued' || review.holding || liquid.revealing}>
          {(cutterProject || (cookieCutterOpen && cookieCutterSession === navigationSession)) && <div style={{ display: cutterActive && !batchReviewOpen ? undefined : 'none' }}>
            <React.Suspense fallback={<div role="status">Opening cookie cutter…</div>}>
              <CookieCutterWorkspace key={navigationSession} projectManaged initialInput={cookieCutterInput}
                active={cutterActive && !batchReviewOpen} onNavigationChange={setCutterNavigation}
                onClose={() => void useStageNavigation.getState().go(-1)} />
            </React.Suspense>
          </div>}
          {!cutterActive && !batchReviewOpen && <>
          <AnimatePresence mode="wait" custom={state.view}>
          {state.view === 'project-asset' && state.explorerTarget && <motion.div key="project-asset" style={{ position: 'absolute', inset: 0 }} initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
            <ProjectAssetView target={state.explorerTarget} />
          </motion.div>}
          {state.view === 'drop' && (
            <motion.div
              key="drop"
              style={{ position: 'absolute', inset: 0 }}
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              transition={{ duration: 0.3 }}
            >
              <DropZone
                initialPrompt={state.composerPrompt}
                onOpenEmptyScene={handleNewEmptyScene}
                onPromptDraftChange={retainComposerPrompt}
                onImageDropped={handleImageDropped}
                onMultipleImages={handleMultipleImages}
                onPromptSubmit={handlePromptSubmit}
                isGeneratingConcept={state.isGeneratingConcept}
                isIntro={isIntro}
                selectedModelId={state.selectedModelId}
                initialStagedFiles={state.multiFiles}
                initialBatchFiles={batchStagedFiles}
                onBatchFilesChange={setBatchStagedFiles}
                batchSelected={batchSelected}
                onOpenBatch={openBatchReviewFiles}
                onCustomBatchPromptsSubmit={openCustomBatchPrompts}
                batchGenerationSettings={<PromptBatchGenerationSettings draft={promptBatchSettingsDraft} onChange={changePromptBatchSettings} />}
                onSelectBatch={selectBatch}
                onClearBatch={clearBatchSelection}
                photogrammetrySelected={photogrammetrySelected}
                onClearPhotogrammetry={clearPhotogrammetry}
                cookieCutterSelected={cookieCutterSelected}
                initialCookieCutterFiles={cookieCutterStagedFiles}
                onCookieCutterFilesChange={setCookieCutterStagedFiles}
                onSelectCookieCutter={selectCookieCutter}
                onClearCookieCutter={clearCookieCutter}
                onOpenCookieCutter={openCookieCutter}
                onStagedFilesChange={files => setState(prev => {
                  if (prev.view !== 'drop') return prev;
                  if (prev.multiFiles === files) return prev;
                  return { ...prev, multiFiles: files.length > 0 ? files : undefined };
                })}
              />
            </motion.div>
          )}

          {review.view === 'multi' && (
            <motion.div key="multi" inert={review.holding} style={{ position: 'absolute', inset: 0 }} initial={{ opacity: 0 }} animate={{ opacity: 1 }}
              exit="leave" variants={{ leave: view => ({ opacity: 0, transition: { duration: view === 'generating' ? .5 : 0 } }) }}>
              <MultiImageInput
                initialFiles={(state.multiFiles && state.multiFiles.length > 0 ? state.multiFiles : useProjectStore.getState().multiFiles) || []}
                preparedSelection={state.reconstructionSelection}
                onGenerate={handleReconstruct}
                busy={Boolean(state.isSubmittingMulti)}
                error={state.error}
                modelId={state.selectedModelId}
              />
            </motion.div>
          )}

          {state.view === 'reference' && (
            <motion.div key="reference" style={{ position: 'absolute', inset: 0 }}
              initial={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: .25 }}>
              <ReferenceGenerationVisualizer model={state.selectedModelId} />
            </motion.div>
          )}

          {review.view === 'segment' && (
            <motion.div
              key="segment"
              inert={review.holding}
              style={{ position: 'absolute', inset: 0 }}
              initial={{ opacity: 0, x: 30 }} animate={{ opacity: 1, x: 0 }} exit="leave"
              variants={{ leave: view => view === 'generating'
                ? { opacity: 0, x: 0, transition: { duration: .5 } }
                : { opacity: 0, x: -30 } }}
              transition={{ duration: 0.35, ease: 'easeOut' }}
            >
              <SegmentView
                prompt={state.prompt}
                referenceProgressId={state.referenceProgressId}
                modelId={state.selectedModelId}
                isGeneratingConcept={state.isGeneratingConcept}
                onConfirm={handleSegmentConfirm}
              />
            </motion.div>
          )}

          {laserSource && !showHold && !windowHiddenHeadless && (
            <motion.div key="legacy-laser" style={{ position: 'absolute', inset: '49px 0 0', background: '#050508' }}
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              <PrintBuildPreview imageUrl={laserSource} progress={activeSession.progress} prompt={state.prompt} />
              {state.jobId && <ProgressOverlay key={state.jobId} jobId={state.jobId}
                onComplete={() => {}} onError={() => {}} onProgressChange={setGenerationProgress} />}
            </motion.div>
          )}

          {state.view === 'viewport' && !windowHiddenHeadless && (state.glbUrl || activeBatchGroup || state.jobId === SCRATCH_SCENE_ID) && (
            <motion.div
              key="viewport"
              inert={liquid.revealing}
              style={{ position: 'absolute', inset: 0 }}
              initial={liquid.revealing ? false : { opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }}
              transition={{ duration: 0.4, ease: 'easeOut' }}
            >
              <Viewport3D
                key={state.jobId === TUTORIAL_SCENE_ID ? `demo-${demoRun}` : 'project'}
                glbUrl={state.glbUrl}
                jobId={state.jobId || ''}
                isGenerating={state.isRegenerating}
                onRegenerate={handleMeshRegenerate}
                hasTexture={state.generateTexture ?? false}
                originalFileName={state.imageFile?.name || (state.prompt ? 'prompt_generation' : undefined)}
                onStartNew={handleStartNew}
                scratchScene={state.jobId === SCRATCH_SCENE_ID}
                onNewEmptyScene={handleNewEmptyScene}
                batchGroup={activeBatchGroup}
                batchActiveItemId={activeBatchItemId}
                onSelectBatchItem={handleSelectBatchItem}
                onOpenBatchReferences={activeBatchGroup ? handleOpenBatchReferences : undefined}
                previewEditState={previewEditState}
                onPreviewEditStateChange={handleDesktopPreviewEditStateChange}
                onPreviewControllerReady={handlePreviewControllerReady}
                onLiquidReady={liquid.ready}
              />
              {legacyGeneration && <FusionInspector disabled={state.isRegenerating} attemptIdentity={state.fusionAttemptId}
                onFuse={async (identity, sourceId, texture, action = 'assemble') => {
                const { session, setState, setGenerationProgress, isGeneratingRef, meshEpochRef, meshRequestRef, activeMeshJobRef } = projectSessions.capture();
                if (isGeneratingRef.current) throw new Error('Another generation is running.');
                isGeneratingRef.current = true;
                const epoch = ++meshEpochRef.current;
                try {
                  await projectSessions.acquire(session.id);
                  const form = new FormData();
                  form.append('preferred_source_id', sourceId);
                  form.append('generate_texture', String(texture));
                  form.append('action', action);
                  const response = await projectSessions.submit(session.id, `${API}/reconstruction/${encodeURIComponent(identity)}/fuse`, { method: 'POST', body: form });
                  const result = await response.json();
                  if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : 'Fusion could not start.');
                  if (epoch !== meshEpochRef.current) {
                    void fetch(`${API}/jobs/${result.job_id}/cancel`, { method: 'POST' });
                    return;
                  }
                  meshRequestRef.current = { generation: { model_id: 'da3-base', input_count: result.input_count,
                    reconstruction_id: result.reconstruction_id, pipeline: result.pipeline, preferred_source_id: sourceId,
                    cached_fusion_only: true, cached_fusion_action: action,
                    generate_texture: result.generate_texture } };
                  activeMeshJobRef.current = result.job_id;
                  setGenerationProgress(0);
                  setState(previous => ({ ...previous, jobId: result.job_id, isRegenerating: true,
                    generateTexture: result.generate_texture, error: undefined }));
                } catch (cause) { if (epoch === meshEpochRef.current) isGeneratingRef.current = false; projectSessions.finish(session.id); throw cause; }
              }} onRefine={(selection, photos) => setState(previous => ({ ...previous,
                view: 'multi', selectedModelId: 'da3-base', multiFiles: photos, reconstructionSelection: selection,
                error: undefined }))} />}
              {state.isRegenerating && state.jobId && <ProgressOverlay jobId={state.jobId}
                onComplete={() => {}} onError={() => {}}
                onProgressChange={setGenerationProgress} />}
            </motion.div>
          )}
        </AnimatePresence>
          {liquid.visible && <LiquidGeneration opacity={liquid.opacity} jobId={state.view === 'generating' ? state.jobId : undefined}
            target={liquid.target} onFirstFrame={review.release} onFinish={liquid.finish} onProgressChange={setGenerationProgress} />}
          </>}

          </ViewportEditsBlocked>
          </div>
          </div>

        {showHold && <div className="project-generation-hold popup-glass-surface" role="status">
          <strong>On hold</strong><span>{activeSession.reason}</span>
          <button type="button" onClick={async () => { await createNewProject();
            if (projectSessions.active()?.id !== activeSession.id) selectBatch(); }}>Add to queue</button>
        </div>}

        {/* Error toast */}
        <AnimatePresence>
          {state.error && (
            <motion.div
              initial={{ opacity: 0, y: 30 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 30 }}
              onClick={() => setState(prev => ({ ...prev, error: undefined }))}
              style={{
                position: 'fixed', bottom: 32, left: '50%', transform: 'translateX(-50%)',
                background: 'rgba(239,68,68,0.15)',
                border: '1px solid rgba(239,68,68,0.4)',
                borderRadius: 12, padding: '12px 20px',
                color: '#FCA5A5', fontSize: 13, maxWidth: 480,
                backdropFilter: 'blur(16px)', zIndex: 400, cursor: 'pointer',
              }}
            >
              ⚠ {state.error} <span style={{ marginLeft: 12, opacity: 0.6 }}>(click to dismiss)</span>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Global Toast Notification */}
        <AnimatePresence>
          {toast && (
            <motion.div
              initial={{ opacity: 0, y: -20, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -15, scale: 0.95 }}
              transition={{ duration: 0.25 }}
              style={{
                position: 'fixed',
                top: 42,
                right: 20,
                zIndex: 14000,
                display: 'flex',
                alignItems: 'flex-start',
                gap: 12,
                padding: '12px 18px',
                maxWidth: 420,
                borderRadius: 12,
                background: 'rgba(10, 15, 30, 0.94)',
                backdropFilter: 'blur(16px)',
                WebkitBackdropFilter: 'blur(16px)',
                border: `1px solid ${
                  toast.type === 'error'
                    ? 'rgba(239, 68, 68, 0.45)'
                    : toast.type === 'warning'
                    ? 'rgba(245, 158, 11, 0.45)'
                    : toast.type === 'success'
                    ? 'rgba(52, 211, 153, 0.45)'
                    : 'rgba(56, 189, 248, 0.45)'
                }`,
                boxShadow: '0 12px 36px rgba(0, 0, 0, 0.6), 0 0 20px rgba(0, 0, 0, 0.4)',
                color: '#F8FAFC',
              }}
            >
              <div style={{
                fontSize: 18,
                lineHeight: 1,
                marginTop: 1,
                color:
                  toast.type === 'error'
                    ? '#EF4444'
                    : toast.type === 'warning'
                    ? '#F59E0B'
                    : toast.type === 'success'
                    ? '#34D399'
                    : '#38BDF8',
              }}>
                {toast.type === 'error' ? '✕' : toast.type === 'warning' ? '⚠️' : toast.type === 'success' ? '✓' : 'ℹ️'}
              </div>
              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 3 }}>
                <div style={{ fontSize: 13, fontWeight: 700, letterSpacing: '0.2px' }}>
                  {toast.title}
                </div>
                <div style={{ fontSize: 12, color: '#94A3B8', lineHeight: 1.4 }}>
                  {toast.message}
                </div>
              </div>
              <button
                onClick={() => setToast(null)}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: '#64748B',
                  cursor: 'pointer',
                  fontSize: 14,
                  padding: '0 4px',
                  lineHeight: 1,
                }}
                onMouseEnter={(e) => (e.currentTarget.style.color = '#F8FAFC')}
                onMouseLeave={(e) => (e.currentTarget.style.color = '#64748B')}
              >
                ✕
              </button>
            </motion.div>
          )}
        </AnimatePresence>
        </WorkspaceSurface>

        {/* On-Hover Sneak Peek Overlay Popup */}
        <NavigationHoverPreview
          isOpen={isHoverPreviewOpen && !isNavigationOpen}
          onMouseEnter={handlePopupMouseEnter}
          onMouseLeave={handlePopupMouseLeave}
          onStartNew={handleStartNew}
        />
      </WorkspaceRevealShell>

      {/* VS Code style bottom status bar with Live Hardware HUD */}
      <GuidanceHost
        isIntro={isIntro}
        activeSurface={
          batchReviewOpen
            ? 'batch-review'
            : state.view === 'viewport'
            ? 'viewport'
            : state.view === 'segment'
            ? 'segment'
            : state.view === 'drop'
            ? 'drop'
            : 'global'
        }
        sidebarOpen={isNavigationOpen}
        hoverPreviewOpen={isHoverPreviewOpen && !isNavigationOpen}
        onOpenTutorialModel={source => void launchTour(true, source)}
        onExitTutorialModel={handleExitTutorialModel}
      />
      <StatusBar
        isIntro={isIntro}
        onStatusChange={handleApiStatusChange}
        contextStatus={
          showHold ? 'Generation on hold' : state.isGeneratingConcept
            ? 'Generating reference'
            : state.isRegenerating
            ? 'Regenerating draft'
            : (state.view === 'generating' || isGeneratingRef.current || activeMeshJobRef.current)
            ? 'Generating 3D'
            : undefined
        }
      />
    </div>
    </RemotePairingProvider>
  );
}
