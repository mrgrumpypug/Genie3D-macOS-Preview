import { create } from 'zustand';
import type { SetStateAction } from 'react';
import type { BatchGroup } from '../batch/batchApi';
import type { BatchReviewDraft } from '../batch/batchReviewModel';
import { createProjectStore, useProjectStore } from '../../store/useProjectStore';
import type { ProjectStoreState } from '../../store/useProjectStore';
import type { ReconstructionSelection } from '../../components/MultiImageInput';
import type { ExplorerTarget } from '../../store/useProjectExplorer';
import { GenerationQueue } from './generationQueue';
import type { GenerationAvailability } from './generationQueue';

export interface ProjectWorkspace {
  view: 'drop' | 'multi' | 'reference' | 'segment' | 'generating' | 'viewport' | 'project-asset';
  explorerTarget?: ExplorerTarget;
  imageFile?: File; multiFiles?: File[]; reconstructionSelection?: ReconstructionSelection;
  isSubmittingMulti?: boolean; imageUrl?: string; cutoutUrl?: string; prompt?: string;
  legacyLaser?: boolean;
  selectedModelId?: string; jobId?: string; glbUrl?: string; generateTexture?: boolean;
  isGeneratingConcept?: boolean; referenceProgressId?: string; isRegenerating?: boolean;
  error?: string; fusionAttemptId?: string; composerPrompt?: string;
  batchGroupId?: string;
}
type Ref<T> = { current: T };
const ref = <T,>(current: T): Ref<T> => ({ current });
function runtime() {
  return {
    isGeneratingRef: ref(false), meshEpochRef: ref(0), conceptEpochRef: ref(0),
    activeMeshJobRef: ref<string | null>(null),
    meshRequestRef: ref<{ sourceConceptId?: string; generation?: Record<string, unknown> } | null>(null),
    interruptedJobRef: ref<{ jobId?: string; timestamp: number } | null>(null),
    release: undefined as undefined | (() => void), completing: false,
  };
}
export interface ProjectSession {
  id: string; project: ReturnType<typeof createProjectStore>; workspace: ProjectWorkspace;
  runtime: ReturnType<typeof runtime>; progress: number;
  status: 'idle' | 'queued' | 'running'; reason: string; queueOrder: number;
  createdAt: number; lastOpenedAt: number;
  batch: SessionBatchState;
}
interface SessionBatchState {
  selected: boolean; group: BatchGroup | null; itemId: string | null; focusItemId: string | null;
  reviewDraft: BatchReviewDraft | null; stagedFiles: File[]; reviewOpen: boolean;
}
const emptyBatch = (): SessionBatchState => ({ selected: false, group: null, itemId: null, focusItemId: null, reviewDraft: null, stagedFiles: [], reviewOpen: false });
export function sessionHasUnsavedWork(session: ProjectSession): boolean {
  const document = session.project.getState();
  return document.isDirty || Boolean(session.workspace.view === 'drop' && session.workspace.composerPrompt?.trim())
    || Boolean(session.batch?.stagedFiles.length || (session.batch?.reviewDraft && !session.batch.reviewDraft.groupId && (session.batch.reviewDraft.images.length || session.batch.reviewDraft.prompts.length)))
    || Boolean(!document.projectFilePath && (document.sourceAsset || document.multiFiles?.length || document.conceptIterationsCount || document.meshVersionsCount || document.cutterProject));
}
interface SessionsState { activeId: string; sessions: ProjectSession[]; queuePaused: boolean }
export const useProjectSessions = create<SessionsState>(() => ({ activeId: '', sessions: [], queuePaused: false }));

// Only document data travels between the editor and an originating session.
// UI guards, live viewport suppliers and preferences belong to the visible editor.
const documentKeys = [
  'documentSessionId', 'cutterProject', 'projectName', 'isCustomName', 'projectFilePath', 'projectPath',
  'currentRevision', 'savedRevision', 'isDirty', 'lastSavedAt', 'activeConceptId', 'activeMeshId',
  'sourceAsset', 'multiFiles', 'photoReviews', 'conceptIterations', 'meshVersions', 'sculptEditsCount',
  'sculptHistoryBytes', 'sculptHistoryRaw', 'conceptIterationsCount', 'meshVersionsCount',
  'includeSourcePrompt', 'includeConceptIterations', 'includeMeshVersions', 'includeSculptHistory',
  'exportFilename', 'exportResult', 'saveError', 'collisionWarning', 'suggestedSaveName',
] as const satisfies readonly (keyof ProjectStoreState)[];
function documentData(state: ProjectStoreState): Partial<ProjectStoreState> {
  return Object.fromEntries(documentKeys.map(key => [key, state[key]]));
}
let synchronizing = false;
let queueOrder = 0;
function update(id: string, values: Partial<ProjectSession>) {
  useProjectSessions.setState(state => ({ sessions: state.sessions.map(session => session.id === id ? { ...session, ...values } : session) }));
}
function attach(project: ProjectSession['project'], workspace: ProjectWorkspace): ProjectSession {
  const now = Date.now();
  const session: ProjectSession = { id: crypto.randomUUID(), project, workspace, batch: emptyBatch(), runtime: runtime(), progress: 0, status: 'idle', reason: '', queueOrder: 0, createdAt: now, lastOpenedAt: now };
  project.subscribe(state => {
    if (synchronizing) return;
    synchronizing = true;
    try {
      if (useProjectSessions.getState().activeId === session.id) useProjectStore.setState(documentData(state));
      update(session.id, {});
    } finally { synchronizing = false; }
  });
  return session;
}
useProjectStore.subscribe(state => {
  if (synchronizing) return;
  const session = projectSessions.active();
  if (!session) return;
  synchronizing = true;
  try { session.project.setState(documentData(state)); update(session.id, {}); }
  finally { synchronizing = false; }
});

export async function generationAvailability(): Promise<GenerationAvailability> {
  const response = await fetch('http://127.0.0.1:8765/generation/availability', { signal: AbortSignal.timeout(5000) });
  if (response.status === 404) {
    // Existing installed backends already expose these ownership summaries.
    // Keep their ordinary submission locks authoritative for any admission race.
    const [healthResponse, batchResponse] = await Promise.all([
      fetch('http://127.0.0.1:8765/health', { signal: AbortSignal.timeout(5000) }),
      fetch('http://127.0.0.1:8765/batches', { signal: AbortSignal.timeout(5000) }),
    ]);
    if (!healthResponse.ok || !batchResponse.ok) throw new Error('Generation ownership could not be verified.');
    const [health, batch] = await Promise.all([healthResponse.json(), batchResponse.json()]);
    if (health.status !== 'ok' || !['IDLE', 'GENERATING'].includes(health.lifecycle_state) || !Array.isArray(batch.groups)) throw new Error('Generation ownership is unknown.');
    const available = health.lifecycle_state === 'IDLE' && !batch.groups.some((group: { status?: string }) => ['RUNNING', 'WAITING', 'PAUSING', 'CANCELLING'].includes(group.status || ''));
    return { available, simultaneous: false, reason: available ? '' : 'Waiting for current generations to finish.' };
  }
  if (!response.ok) throw new Error('Generation availability is unavailable.');
  const value = await response.json();
  if (typeof value.available !== 'boolean' || typeof value.simultaneous !== 'boolean' || typeof value.reason !== 'string') throw new Error('Invalid generation availability.');
  return value;
}
export const generationQueue = new GenerationQueue(generationAvailability);
// Navigation guards always read the visible project; async generation handlers
// instead capture the originating runtime once, before their first await.
export const activeProjectRuntime = Object.fromEntries(
  ['isGeneratingRef', 'meshEpochRef', 'conceptEpochRef', 'activeMeshJobRef', 'meshRequestRef', 'interruptedJobRef'].map(key => [key, {
    get current() { return (projectSessions.active()!.runtime[key as keyof ReturnType<typeof runtime>] as Ref<unknown>).current; },
    set current(value: unknown) { (projectSessions.active()!.runtime[key as keyof ReturnType<typeof runtime>] as Ref<unknown>).current = value; },
  }]),
) as Pick<ReturnType<typeof runtime>, 'isGeneratingRef' | 'meshEpochRef' | 'conceptEpochRef' | 'activeMeshJobRef' | 'meshRequestRef' | 'interruptedJobRef'>;
export const projectSessions = {
  clearBatch() { const session = this.active(); if (session) update(session.id, { batch: emptyBatch() }); },
  setBatchField<K extends keyof SessionBatchState>(key: K, value: SetStateAction<SessionBatchState[K]>, id = useProjectSessions.getState().activeId) {
    const session = this.get(id);
    if (!session) return;
    const next = typeof value === 'function' ? (value as (previous: SessionBatchState[K]) => SessionBatchState[K])(session.batch[key]) : value;
    if (next !== session.batch[key]) update(session.id, { batch: { ...session.batch, [key]: next } });
  },
  pauseQueue() { generationQueue.pause(); useProjectSessions.setState({ queuePaused: true }); },
  resumeQueue() { generationQueue.resume(); useProjectSessions.setState({ queuePaused: false }); },
  stopQueue() { for (const session of useProjectSessions.getState().sessions) if (session.status === 'queued') generationQueue.cancel(session.id); this.resumeQueue(); },
  initialize(workspace: ProjectWorkspace) {
    if (this.active()) return;
    const project = createProjectStore(); project.setState(documentData(useProjectStore.getState()));
    const session = attach(project, workspace);
    useProjectSessions.setState({ activeId: session.id, sessions: [session] });
  },
  active(): ProjectSession | undefined {
    const state = useProjectSessions.getState(); return state.sessions.find(session => session.id === state.activeId);
  },
  get(id: string) { return useProjectSessions.getState().sessions.find(session => session.id === id); },
  forJob(id?: string) { return id ? useProjectSessions.getState().sessions.find(session => session.runtime.activeMeshJobRef.current === id) : undefined; },
  capture(id = useProjectSessions.getState().activeId) {
    const session = this.get(id);
    if (!session) throw new Error('Project session is unavailable.');
    return { session, project: session.project, ...session.runtime,
      setState: (next: ProjectWorkspace | ((state: ProjectWorkspace) => ProjectWorkspace)) => this.setWorkspace(session.id, next),
      setGenerationProgress: (progress: number) => update(session.id, { progress }),
    };
  },
  setWorkspace(id: string, next: ProjectWorkspace | ((state: ProjectWorkspace) => ProjectWorkspace)) {
    const session = this.get(id); if (!session) return;
    const workspace = typeof next === 'function' ? next(session.workspace) : next;
    if (workspace !== session.workspace) update(id, { workspace });
  },
  updateActive(next: ProjectWorkspace | ((state: ProjectWorkspace) => ProjectWorkspace)) {
    projectSessions.setWorkspace(useProjectSessions.getState().activeId, next);
  },
  activate(id: string) {
    const session = this.get(id); if (!session) return;
    update(id, { lastOpenedAt: Date.now() });
    synchronizing = true;
    try {
      useProjectSessions.setState({ activeId: id });
      useProjectStore.setState({ ...documentData(session.project.getState()), activeMeshBlobSupplier: null, preserveEditor: null,
        exportError: null, exportProgress: 0, isHubOpen: false });
    } finally { synchronizing = false; }
  },
  create(workspace: ProjectWorkspace, activate = true) {
    const project = createProjectStore(); project.setState({ projectPath: useProjectStore.getState().projectPath });
    const session = attach(project, workspace);
    useProjectSessions.setState(state => ({ sessions: [...state.sessions, session] }));
    if (activate) this.activate(session.id);
    return session;
  },
  async acquire(id: string) {
    const session = this.get(id); if (!session) throw new Error('Project session is unavailable.');
    update(id, { queueOrder: ++queueOrder });
    try {
      const release = await generationQueue.acquire(id, (status, reason) => update(id, { status, reason }));
      session.runtime.release = release;
    } catch (error) {
      if (!session.runtime.release) update(id, { status: 'idle', reason: '' });
      throw error;
    }
  },
  async waitUntilIdle(id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.get(id)?.status === 'idle') return;
    await new Promise<void>((resolve, reject) => {
      const stop = useProjectSessions.subscribe(() => {
        if (this.get(id)?.status === 'idle') { stop(); signal.removeEventListener('abort', abort); resolve(); }
      });
      const abort = () => { stop(); reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
    });
  },
  async submit(id: string, url: string, init: RequestInit): Promise<Response> {
    while (true) {
      const response = await fetch(url, init);
      if (response.status !== 409 && response.status !== 429) return response;
      let reason = '';
      try { const body = await response.clone().json(); reason = String(body.detail || body.error || ''); } catch { return response; }
      if (!/another .*generation.*(running|progress)|generation already in progress|using the hardware/i.test(reason)) return response;
      // Availability is advisory. A different client can win submission; only
      // an explicit busy rejection is retryable, never an ambiguous HTTP loss.
      this.finish(id);
      await this.acquire(id);
    }
  },
  finish(id: string) {
    const session = this.get(id); if (!session) return;
    const release = session.runtime.release; session.runtime.release = undefined;
    session.runtime.completing = false;
    update(id, { status: 'idle', reason: '' }); release?.();
  },
  hasProtectedWork() { return useProjectSessions.getState().sessions.some(session => session.status !== 'idle' || sessionHasUnsavedWork(session)); },
};

/** Stable actions follow the active session, like the workspace setter. Async
 * callers validate their captured owner before publishing navigation. */
const batchSetter = <K extends keyof SessionBatchState>(key: K) => (value: SetStateAction<SessionBatchState[K]>) => projectSessions.setBatchField(key, value);
export const sessionBatchActions = {
  setBatchSelected: batchSetter('selected'), setActiveBatchGroup: batchSetter('group'),
  setActiveBatchItemId: batchSetter('itemId'), setBatchFocusItemId: batchSetter('focusItemId'),
  setBatchReviewDraft: batchSetter('reviewDraft'), setBatchStagedFiles: batchSetter('stagedFiles'), setBatchReviewOpen: batchSetter('reviewOpen'),
};
