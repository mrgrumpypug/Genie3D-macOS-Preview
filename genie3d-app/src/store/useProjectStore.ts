import { create } from 'zustand';
import { useProjectLibraryStore } from './useProjectLibraryStore';
import { useMediaLibraryStore } from './useMediaLibraryStore';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { cutterProjectMetadata, CUTTER_IMAGE_ROLES, restoreCutterProject } from '../features/cookie-cutter/project';
import type { CutterProject } from '../features/cookie-cutter/project';

function slicerPreferences(): { paths: Record<string, string>; preferred?: string } {
  try {
    const value = JSON.parse(localStorage.getItem('genie3d:slicer_preferences') || '{}');
    return { paths: value?.paths && typeof value.paths === 'object' ? value.paths : {}, preferred: typeof value?.preferred === 'string' ? value.preferred : undefined };
  }
  catch { return { paths: {} }; }
}
function saveSlicerPreferences(value: ReturnType<typeof slicerPreferences>) {
  try { localStorage.setItem('genie3d:slicer_preferences', JSON.stringify(value)); } catch {}
}

async function fetchAsset(url: string): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) throw new Error('A project asset could not be read. The project has not been saved.');
  const blob = await response.blob();
  if (!blob.size) throw new Error('A project asset is empty. The project has not been saved.');
  return blob;
}

export async function sameSelection(a: Blob | undefined, b: Blob): Promise<boolean> {
  if (!a) return false;
  if (a === b) return true;
  if (a.size === b.size) {
    const [left, right] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
    const bytes = new Uint8Array(right);
    if (new Uint8Array(left).every((byte, i) => byte === bytes[i])) return true;
  }
  // PNG encoders may differ even when the selected subject pixels are identical.
  if (typeof createImageBitmap === 'undefined' || typeof document === 'undefined') return false;
  const images: ImageBitmap[] = [];
  try {
    images.push(await createImageBitmap(a));
    images.push(await createImageBitmap(b));
    const [left, right] = images;
    if (left.width !== right.width || left.height !== right.height) return false;
    const canvas = document.createElement('canvas');
    canvas.width = left.width; canvas.height = left.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.drawImage(left, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.drawImage(right, 0, 0);
    const other = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== other[i]) return false;
    return true;
  } catch { return false; }
  finally { images.forEach(image => image.close()); }
}

export type HubNav =
  | 'save_project'
  | 'save_project_as'
  | 'glb'
  | 'stl'
  | 'obj'
  | '3mf'
  | 'fbx'
  | 'ply'
  | 'send_to_slicer'
  | 'send_fbx'
  | 'send_saved_fbx'
  | 'send_to_printer';

export interface SlicerInfo {
  id: string;
  name: string;
  installed: boolean;
  path: string | null;
  preferred_format: string;
  description: string;
}

export interface ExportResult {
  filename: string;
  path: string;
  sizeMb: number;
  durationSec: number;
  format: string;
}

export interface CollisionCheckResult {
  exists: boolean;
  suggested_name: string;
  path: string;
}

export type ConceptSourceKind = 'generated' | 'imported';

export interface ConceptIteration {
  id: string;
  url: string;
  blob?: Blob;
  byteSize: number;
  prompt?: string;
  sourceKind?: ConceptSourceKind;
  view_plan?: Record<string, any>;
  timestamp: number;
  maskBlob?: Blob;
  maskUrl?: string;
  maskRevision?: number;
}

export interface MeshCameraState {
  position: [number, number, number];
  target: [number, number, number];
  zoom: number;
}

export interface MeshVersion {
  id: string;
  sourceConceptId?: string;
  previewUrl?: string;
  editedBlob?: Blob;
  editedUrl?: string;
  generation?: Record<string, unknown>;
  camera?: MeshCameraState;
  glbUrl: string;
  blob?: Blob;
  byteSize: number;
  vertexCount?: number;
  triangleCount?: number;
  timestamp: number;
  label: string;
}

export interface ProjectSourceAsset {
  file?: File;
  blob?: Blob;
  url?: string;
  prompt?: string;
  sourceKind?: ConceptSourceKind;
  byteSize: number;
}

export interface PhotoReview {
  id: string;
  source: File;
  selectedFile?: File;
  manual: boolean;
}

export interface ProjectStoreState {
  // Hub visibility & active pane
  isHubOpen: boolean;
  hubNav: HubNav;
  openHub: (nav?: HubNav) => void;
  closeHub: () => void;
  setHubNav: (nav: HubNav) => void;

  // Project document metadata & revisions
  documentSessionId: string;
  cutterProject: CutterProject | null;
  updateCutterProject: (project: CutterProject) => void;
  projectName: string;
  isCustomName?: boolean;
  projectFilePath: string;
  projectPath: string;
  currentRevision: number;
  savedRevision: number;
  isDirty: boolean;
  isSaving: boolean;
  saveSuccessFeedback: boolean;
  saveError: string | null;
  lastSavedAt: string | null;

  // Session assets & counts
  activeConceptId: string | null;
  activeMeshId: string | null;
  sourceAsset: ProjectSourceAsset | null;
  multiFiles: File[] | null;
  photoReviews: PhotoReview[];
  setPhotoSelection: (source: File, selected: File, manual: boolean) => Promise<void>;
  conceptIterations: ConceptIteration[];
  meshVersions: MeshVersion[];
  sculptEditsCount: number;
  sculptHistoryBytes: number;
  sculptHistoryRaw: string | null;

  // History inclusion controls (Section 6 & Mockup 5)
  includeSourcePrompt: boolean;
  includeConceptIterations: boolean;
  includeMeshVersions: boolean;
  includeSculptHistory: boolean;
  conceptIterationsCount: number;
  meshVersionsCount: number;
  collisionWarning: string | null;
  suggestedSaveName: string | null;

  // Export parameters (Mockup 4)
  exportFilename: string;
  exportLocation: string;
  exportUnits: 'mm' | 'cm' | 'm' | 'in';
  slicerUnits: 'mm' | 'cm' | 'm' | 'in';
  applyTransforms: boolean;
  repairMesh: boolean;
  autoLevelMesh: boolean;

  // Export execution & progress state (Mockup 3 & Mockup 2)
  isExporting: boolean;
  exportProgress: number;
  exportStatusLabel: string;
  exportStepIndex: number; // 0: idle, 1: prep, 2: repair, 3: write, 4: ready
  stepTimes: {
    prep: string;
    repair: string;
    write: string;
    ready: string;
  };
  exportResult: ExportResult | null;
  exportError: string | null;

  // Slicer registry & handoff (Mockup 1)
  slicers: SlicerInfo[];
  isDetectingSlicers: boolean;
  slicerError: string | null;
  refreshSlicers: () => Promise<void>;
  browseSlicer: (id: string, folder?: boolean) => Promise<void>;
  selectedSlicerId: string;
  rememberSlicerChoice: boolean;

  // Close protection (CloseGuard)
  isCloseGuardOpen: boolean;
  closeGuardReason: string;
  closeGuardMode: 'save' | 'stop-work';
  pendingCloseAction: (() => void) | null;
  openCloseGuard: (reason?: string, onConfirmClose?: () => void) => void;
  closeCloseGuard: (confirmed?: boolean) => void;
  closeGuardCancelled: (() => void) | null;
  preserveEditor: (() => Promise<void>) | null;
  actionPending: boolean;
  requestAction: (reason: string | undefined, action: () => void | Promise<void>) => Promise<boolean>;

  // Actions
  setProjectName: (name: string, isCustom?: boolean) => void;
  setProjectPath: (path: string) => void;
  incrementRevision: () => void;
  markClean: () => void;
  setHistoryToggle: (key: 'source' | 'concepts' | 'meshes' | 'sculpt', value: boolean) => void;
  setExportOption: <K extends 'exportUnits' | 'slicerUnits' | 'applyTransforms' | 'repairMesh' | 'autoLevelMesh' | 'exportFilename' | 'exportLocation'>(
    key: K,
    value: ProjectStoreState[K]
  ) => void;
  setSelectedSlicer: (slicerId: string) => void;
  setRememberSlicerChoice: (remember: boolean) => void;

  // Asset registration actions
  setActiveConceptId: (id: string | null) => void;
  setActiveMeshId: (id: string) => void;
  updateMeshPreview: (id: string, previewUrl: string) => void;
  updateMeshCamera: (id: string, camera: MeshCameraState) => void;
  snapshotMesh: (id: string, blob: Blob) => void;
  updateConceptMask: (id: string, maskBlob: Blob, maskUrl: string, revision?: number, edited?: boolean) => void;
  setSourceAsset: (asset: Partial<ProjectSourceAsset> | null) => void;
  setMultiFiles: (files: File[] | null, options?: { restored?: boolean }) => void;
  recordConceptIteration: (blob: Blob, url: string, prompt?: string, view_plan?: Record<string, any>, sourceKind?: ConceptSourceKind) => void;
  recordMeshVersion: (glbUrl: string, blob?: Blob, byteSize?: number, vertexCount?: number, triangleCount?: number, provenance?: { sourceConceptId?: string; generation?: Record<string, unknown> }) => void;
  recordSculptEdit: (strokeBytes?: number, rawHistory?: string) => void;
  clearProjectSession: () => void;
  checkCollision: (name?: string, folder?: string) => Promise<void>;

  // Slicer & native operations
  activeMeshBlobSupplier: (() => Promise<Blob>) | null;
  setActiveMeshBlobSupplier: (supplier: (() => Promise<Blob>) | null) => void;
  initNativeEnvironment: () => Promise<void>;
  browseProjectFolder: () => Promise<void>;
  browseExportFolder: () => Promise<void>;
  saveProject: (isSaveAs?: boolean) => Promise<boolean>;
  importProject: (file: File) => Promise<void>;
  runExport: (format: string, meshBlobSupplier?: () => Promise<Blob>, overrideUnits?: 'mm' | 'cm' | 'm' | 'in', unique?: boolean) => Promise<ExportResult | undefined>;
  cancelExport: () => void;
  openExportedFolder: () => Promise<void>;
  launchSlicerWithExport: () => Promise<void>;
  recoveredSession: { path: string; name: string; modifiedAt: number } | null;
  checkAutosaveRecovery: () => Promise<void>;
  restoreAutosavedSession: () => Promise<void>;
  discardAutosavedSession: () => Promise<void>;
  autoSaveProject: () => Promise<void>;
}

const DEFAULT_SLICERS: SlicerInfo[] = [
  {
    id: 'bambu_studio',
    name: 'Bambu Studio',
    installed: false,
    path: null,
    preferred_format: '3mf',
    description: 'Bambu Studio installation has not been detected.',
  },
  {
    id: 'prusa_slicer',
    name: 'PrusaSlicer',
    installed: false,
    path: null,
    preferred_format: '3mf',
    description: 'PrusaSlicer installation has not been detected.',
  },
  {
    id: 'creality_print',
    name: 'Creality Print',
    installed: false,
    path: null,
    preferred_format: 'stl',
    description: 'Choose Creality Print for your printing workflow.',
  },
  {
    id: 'orca_slicer',
    name: 'OrcaSlicer',
    installed: false,
    path: null,
    preferred_format: '3mf',
    description: 'Choose OrcaSlicer for your printing workflow.',
  },
];

// A background project owns its own actions/get/set closures. Copying actions
// from the visible store would let late results mutate a different document.
export const createProjectStore = () => {
  // A print copy and a document export must cancel independently.
  let exportAbortController: AbortController | null = null;
  let slicerChosen = false;
  return create<ProjectStoreState>((set, get) => ({
  // Hub
  isHubOpen: false,
  hubNav: 'save_project',
  openHub: (nav) => set({ isHubOpen: true, hubNav: nav ?? get().hubNav }),
  closeHub: () => set(state => ({ isHubOpen: false, hubNav: state.hubNav === 'send_saved_fbx' ? 'send_fbx' : state.hubNav })),
  setHubNav: (nav) => {
    if (get().hubNav === 'send_fbx' && get().isExporting) return;
    // When switching export formats, update default filename extension
    if (['glb', 'stl', 'obj', '3mf', 'fbx', 'ply'].includes(nav)) {
      const base = get().projectName.replace(/\.[^/.]+$/, '');
      set({
        hubNav: nav,
        exportFilename: `${base}.${nav}`,
        exportResult: null,
        isExporting: false,
      });
    } else {
      set({ hubNav: nav });
    }
  },

  // Project document metadata
  documentSessionId: crypto.randomUUID(),
  cutterProject: null,
  updateCutterProject: (project) => set(state => {
    const previous = state.cutterProject;
    const changed = !previous || JSON.stringify(cutterProjectMetadata(previous)) !== JSON.stringify(cutterProjectMetadata(project))
      || CUTTER_IMAGE_ROLES.some(role => previous.images[role]?.blob !== project.images[role]?.blob);
    if (!changed) return {};
    const meaningful = previous ? JSON.stringify({ ...cutterProjectMetadata(previous), editor: undefined }) !== JSON.stringify({ ...cutterProjectMetadata(project), editor: undefined })
      || CUTTER_IMAGE_ROLES.some(role => previous.images[role]?.blob !== project.images[role]?.blob)
      : project.design.points.length > 0 || !!project.images.original;
    return { cutterProject: project, ...(previous?.design.name !== project.design.name ? { projectName: project.design.name } : {}),
      ...(meaningful ? { currentRevision: state.currentRevision + 1, isDirty: true } : {}) };
  }),
  projectName: 'Untitled project',
  isCustomName: false,
  projectFilePath: '',
  projectPath: '',
  currentRevision: 0,
  savedRevision: 0,
  isDirty: false,
  isSaving: false,
  saveSuccessFeedback: false,
  saveError: null,
  lastSavedAt: null,

  // Session assets
  activeConceptId: null,
  activeMeshId: null,
  sourceAsset: null,
  multiFiles: null,
  photoReviews: [],
  setPhotoSelection: async (source, selected, manual) => {
    const previous = get().photoReviews.find(item => item.source === source);
    if (!previous) return;
    const equal = await sameSelection(previous.selectedFile, selected);
    if (get().photoReviews.find(item => item.id === previous.id) !== previous) return;
    set(state => ({ photoReviews: state.photoReviews.map(item => item.id === previous.id
      ? { ...item, selectedFile: selected, manual: item.manual || (manual && !equal) } : item) }));
    if (manual && !equal) get().incrementRevision();
  },
  conceptIterations: [],
  meshVersions: [],
  sculptEditsCount: 0,
  sculptHistoryBytes: 0,
  sculptHistoryRaw: null,

  // History controls
  includeSourcePrompt: true,
  includeConceptIterations: true,
  includeMeshVersions: true,
  includeSculptHistory: true,
  conceptIterationsCount: 0,
  meshVersionsCount: 0,
  collisionWarning: null,
  suggestedSaveName: null,
  activeMeshBlobSupplier: null,
  setActiveMeshBlobSupplier: (supplier) => set({ activeMeshBlobSupplier: supplier }),

  // Export parameters
  exportFilename: '',
  exportLocation: 'Documents / Genie 3D / Exports',
  exportUnits: 'mm',
  slicerUnits: 'cm',
  applyTransforms: true,
  repairMesh: true,
  autoLevelMesh: true,
  recoveredSession: null,

  // Export execution
  isExporting: false,
  exportProgress: 0,
  exportStatusLabel: 'Preparing geometry...',
  exportStepIndex: 0,
  stepTimes: {
    prep: '2.1s',
    repair: '5.3s',
    write: '12.8s',
    ready: '--',
  },
  exportResult: null,
  exportError: null,

  // Slicer registry
  slicers: DEFAULT_SLICERS,
  selectedSlicerId: slicerPreferences().preferred || 'bambu_studio',
  rememberSlicerChoice: Boolean(slicerPreferences().preferred),
  isDetectingSlicers: false,
  slicerError: null,

  // Close Guard
  isCloseGuardOpen: false,
  closeGuardReason: 'You have unsaved changes.',
  closeGuardMode: 'save',
  pendingCloseAction: null,
  closeGuardCancelled: null,
  preserveEditor: null,
  actionPending: false,
  requestAction: async (reason, action) => {
    if (get().isSaving || get().isCloseGuardOpen || get().actionPending) return false;
    set({ actionPending: true, saveError: null });
    try {
      await get().preserveEditor?.();
      if (!get().isDirty) { await action(); return true; }
      return await new Promise<boolean>(resolve => {
        get().openCloseGuard(reason, () => { void Promise.resolve().then(action).then(() => resolve(true), error => {
          set({ saveError: String(error) }); resolve(false);
        }); });
        set({ closeGuardCancelled: () => resolve(false) });
      });
    } catch (error) { set({ saveError: String(error) }); return false; }
    finally { set({ actionPending: false }); }
  },
  openCloseGuard: (reason, onConfirmClose) =>
    set({
      isCloseGuardOpen: true,
      closeGuardMode: 'save',
      closeGuardReason: reason || `You have unsaved changes in "${get().projectName}".`,
      pendingCloseAction: onConfirmClose || null,
    }),
  closeCloseGuard: (confirmed = false) => {
    if (!confirmed) get().closeGuardCancelled?.();
    set({ isCloseGuardOpen: false, pendingCloseAction: null, closeGuardCancelled: null, closeGuardMode: 'save' });
  },

  // Setters
  setProjectName: (name, isCustom = true) => {
    const extRegex = /\.(genie3d|g3d)$/i;
    const cleanName = name.replace(extRegex, '');
    const nameChanged = cleanName !== get().projectName;
    const currentExt = ['glb', 'stl', 'obj', '3mf', 'fbx', 'ply'].includes(get().hubNav)
      ? get().hubNav
      : 'stl';

    set({
      projectName: cleanName,
      isCustomName: isCustom,
      exportFilename: `${cleanName}.${currentExt}`,
    });
    if (isCustom && nameChanged) {
      get().incrementRevision();
    }
    get().checkCollision(cleanName);
  },

  setProjectPath: (path) => {
    set({ projectPath: path });
    get().checkCollision(undefined, path);
  },

  incrementRevision: () =>
    set((state) => {
      const nextRev = state.currentRevision + 1;
      return {
        currentRevision: nextRev,
        isDirty: nextRev !== state.savedRevision,
      };
    }),

  markClean: () =>
    set((state) => ({
      savedRevision: state.currentRevision,
      isDirty: false,
      saveSuccessFeedback: true,
      lastSavedAt: new Date().toLocaleTimeString(),
    })),

  setHistoryToggle: (key, value) => {
    switch (key) {
      case 'source':
        set({ includeSourcePrompt: value });
        break;
      case 'concepts':
        set({ includeConceptIterations: value });
        break;
      case 'meshes':
        set({ includeMeshVersions: value });
        break;
      case 'sculpt':
        set({ includeSculptHistory: value });
        break;
    }
  },

  setExportOption: (key, value) => set({ [key]: value } as any),

  setSelectedSlicer: (slicerId) => {
    slicerChosen = true;
    set({ selectedSlicerId: slicerId, slicerError: null });
    if (get().rememberSlicerChoice) saveSlicerPreferences({ ...slicerPreferences(), preferred: slicerId });
  },
  setRememberSlicerChoice: (remember) => {
    set({ rememberSlicerChoice: remember });
    saveSlicerPreferences({ ...slicerPreferences(), preferred: remember ? get().selectedSlicerId : undefined });
  },
  refreshSlicers: async () => {
    if (get().isDetectingSlicers) return;
    if (!isTauri()) { set({ slicerError: 'Slicer discovery and launch are available in the desktop app.' }); return; }
    set({ isDetectingSlicers: true, slicerError: null });
    try {
      const detected = await invoke<SlicerInfo[]>('detect_slicers', { customPaths: slicerPreferences().paths || {} });
      const current = get().selectedSlicerId;
      // Keep a deliberate choice visible while the user is installing it.
      const keep = detected.some(s => s.id === current && (slicerChosen || s.installed || get().rememberSlicerChoice));
      const selected = keep ? current : detected.find(s => s.installed)?.id ?? detected[0]?.id ?? current;
      set({ slicers: detected, selectedSlicerId: selected });
    } catch (error) { set({ slicerError: `Could not check slicers: ${String(error)}` }); }
    finally { set({ isDetectingSlicers: false }); }
  },
  browseSlicer: async (id, folder = false) => {
    if (get().isDetectingSlicers) return;
    if (!isTauri()) { set({ slicerError: 'Locate slicers in the desktop app.' }); return; }
    set({ slicerError: null, isDetectingSlicers: true });
    try {
      const path = await invoke<string | null>('browse_slicer', { slicerId: id, folder });
      if (!path) return;
      const preferences = slicerPreferences();
      saveSlicerPreferences({ ...preferences, paths: { ...preferences.paths, [id]: path } });
      get().setSelectedSlicer(id);
    } catch (error) { set({ slicerError: String(error) }); return; }
    finally { set({ isDetectingSlicers: false }); }
    await get().refreshSlicers();
  },

  // Asset registration actions
  // Browsing saved versions changes the view, not the document's content.
  setActiveConceptId: (id) => set((state) => id === null || state.conceptIterations.some(item => item.id === id)
    ? { activeConceptId: id } : {}),
  setActiveMeshId: (id) => set((state) => state.meshVersions.some(mesh => mesh.id === id)
    ? { activeMeshId: id } : {}),
  updateMeshPreview: (id, previewUrl) => set(state => ({ meshVersions: state.meshVersions.map(mesh =>
    mesh.id === id ? { ...mesh, previewUrl } : mesh) })),
  updateMeshCamera: (id, camera) => set(state => {
    if (![...camera.position, ...camera.target, camera.zoom].every(Number.isFinite) || camera.zoom <= 0) return {};
    const mesh = state.meshVersions.find(item => item.id === id);
    if (!mesh || JSON.stringify(mesh.camera) === JSON.stringify(camera)) return {};
    return { meshVersions: state.meshVersions.map(item => item.id === id ? { ...item, camera } : item) };
  }),
  snapshotMesh: (id, blob) => set(state => {
    const previous = state.meshVersions.find(mesh => mesh.id === id);
    if (!previous) return {};
    if (previous.editedUrl) URL.revokeObjectURL(previous.editedUrl);
    return { meshVersions: state.meshVersions.map(mesh => mesh.id === id
      ? { ...mesh, editedBlob: blob, editedUrl: URL.createObjectURL(blob) } : mesh) };
  }),
  updateConceptMask: (id, maskBlob, maskUrl, revision, edited = true) => set((state) => {
    const previous = state.conceptIterations.find(c => c.id === id);
    if (!previous || previous.maskBlob === maskBlob) return {};
    const updated = state.conceptIterations.map(c => 
      c.id === id 
        ? { ...c, maskBlob, maskUrl, maskRevision: revision ?? ((c.maskRevision || 0) + 1) }
        : c
    );
    return { conceptIterations: updated, ...(edited ? { currentRevision: state.currentRevision + 1, isDirty: true } : {}) };
  }),
  setSourceAsset: (asset) =>
    set((state) => ({
      sourceAsset: asset ? { ...state.sourceAsset, ...asset } as ProjectSourceAsset : null,
    })),
  setMultiFiles: (files, options) =>
    set((state) => {
      const previous = state.multiFiles;
      const unchanged = files === previous || Boolean(files && previous && files.length === previous.length
        && files.every((file, index) => file === previous[index]));
      if (unchanged) return {};
      const photoReviews = (files || []).map(source => state.photoReviews.find(item => item.source === source)
        || { id: `photo_${crypto.randomUUID()}`, source, manual: false });
      const removedPhoto = previous?.some(file => !files?.includes(file));
      return { multiFiles: files, photoReviews, ...(!options?.restored && removedPhoto
        ? { currentRevision: state.currentRevision + 1, isDirty: true } : {}) };
    }),

  recordConceptIteration: (blob, url, prompt, view_plan, sourceKind) =>
    set((state) => {
      const effectiveSourceKind: ConceptSourceKind = sourceKind ?? (prompt ? 'generated' : 'imported');
      const newIteration: ConceptIteration = {
        id: `concept_${crypto.randomUUID()}`,
        url,
        blob,
        byteSize: blob.size,
        prompt,
        sourceKind: effectiveSourceKind,
        view_plan,
        timestamp: Date.now(),
      };
      const updated = [...state.conceptIterations, newIteration];
      return {
        conceptIterations: updated,
        conceptIterationsCount: updated.length,
        activeConceptId: newIteration.id,
        ...(effectiveSourceKind === 'generated' ? { currentRevision: state.currentRevision + 1, isDirty: true } : {}),
      };
    }),

  recordMeshVersion: (glbUrl, blob, byteSize, vertexCount, triangleCount, provenance) =>
    set((state) => {
      const size = byteSize ?? blob?.size ?? 12 * 1024 * 1024;
      const newVersion: MeshVersion = {
        id: `mesh_${crypto.randomUUID()}`,
        sourceConceptId: provenance ? provenance.sourceConceptId : state.activeConceptId || undefined,
        generation: provenance?.generation,
        glbUrl,
        blob,
        byteSize: size,
        vertexCount,
        triangleCount,
        timestamp: Date.now(),
        label: `Version ${state.meshVersions.length + 1}`,
      };
      const updated = [...state.meshVersions, newVersion];
      return {
        meshVersions: updated,
        meshVersionsCount: updated.length,
        activeMeshId: newVersion.id,
        currentRevision: state.currentRevision + 1,
        isDirty: true,
      };
    }),

  recordSculptEdit: (strokeBytes = 150 * 1024, rawHistory) =>
    set((state) => {
      const nextEdits = state.sculptEditsCount + 1;
      const nextBytes = state.sculptHistoryBytes + strokeBytes;
      const nextRev = state.currentRevision + 1;
      return {
        sculptEditsCount: nextEdits,
        sculptHistoryBytes: nextBytes,
        sculptHistoryRaw: rawHistory ?? state.sculptHistoryRaw,
        currentRevision: nextRev,
        isDirty: true,
      };
    }),

  clearProjectSession: () =>
    set({
      documentSessionId: crypto.randomUUID(),
      cutterProject: null,
      projectName: 'Untitled project',
      isCustomName: false,
      projectFilePath: '',
      exportFilename: 'Untitled project.stl',
      exportResult: null,
      activeMeshBlobSupplier: null,
      activeConceptId: null,
      activeMeshId: null,
      sourceAsset: null,
      multiFiles: null,
      photoReviews: [],
      conceptIterations: [],
      meshVersions: [],
      sculptEditsCount: 0,
      sculptHistoryBytes: 0,
      sculptHistoryRaw: null,
      conceptIterationsCount: 0,
      meshVersionsCount: 0,
      collisionWarning: null,
      suggestedSaveName: null,
      currentRevision: 0,
      savedRevision: 0,
      isDirty: false,
      saveError: null,
    }),

  checkCollision: async (targetName, targetFolder) => {
    const name = (targetName !== undefined ? targetName : get().projectName).trim();
    const folder = (targetFolder !== undefined ? targetFolder : get().projectPath).trim();
    const sameFile = get().projectFilePath.toLowerCase() === `${folder}\\${name}.genie3d`.toLowerCase();
    if (!name || !folder || sameFile) {
      set({ collisionWarning: null, suggestedSaveName: null });
      return;
    }

    try {
      if (isTauri()) {
        const res = await invoke<CollisionCheckResult>('check_project_collision', {
          folder,
          name,
          extension: 'genie3d',
        });
        if (res && res.exists) {
          set({
            collisionWarning: `Name already exists. Will save as ${res.suggested_name}.genie3d`,
            suggestedSaveName: res.suggested_name,
          });
        } else {
          set({ collisionWarning: null, suggestedSaveName: null });
        }
      } else {
        const fd = new FormData();
        fd.append('folder', folder);
        fd.append('name', name);
        fd.append('extension', 'genie3d');
        const res = await fetch('http://127.0.0.1:8765/project/check-collision', {
          method: 'POST',
          body: fd,
        });
        if (res.ok) {
          const data = await res.json();
          if (data && data.exists) {
            set({
              collisionWarning: `Name already exists. Will save as ${data.suggested_name}.genie3d`,
              suggestedSaveName: data.suggested_name,
            });
          } else {
            set({ collisionWarning: null, suggestedSaveName: null });
          }
        }
      }
    } catch (err) {
      console.warn('Collision check notice:', err);
    }
  },

  // Native initialization
  initNativeEnvironment: async () => {
    if (!isTauri()) return;

    try {
      const paths = await invoke<{ projects_dir: string; exports_dir: string }>('get_default_paths');
      if (paths) {
        set({
          projectPath: paths.projects_dir,
          exportLocation: paths.exports_dir,
        });
      }

      await get().refreshSlicers();

    } catch (err) {
      console.warn('Native environment init notice:', err);
    }
  },

  browseProjectFolder: async () => {
    if (isTauri()) {
      try {
        const picked = await invoke<string | null>('pick_folder', {
          defaultPath: get().projectPath,
        });
        if (picked) set({ projectPath: picked });
      } catch (err) {
        console.error('Folder browse error:', err);
      }
    }
  },

  browseExportFolder: async () => {
    if (isTauri()) {
      try {
        const picked = await invoke<string | null>('pick_folder', {
          defaultPath: get().exportLocation,
        });
        if (picked) set({ exportLocation: picked });
      } catch (err) {
        console.error('Export folder browse error:', err);
      }
    }
  },

  importProject: async (file) => {
    const body = new FormData();
    body.append('file', file);
    const response = await fetch('http://127.0.0.1:8765/project/import', { method: 'POST', body });
    if (!response.ok) throw new Error(`Project could not be opened (${response.status}).`);
    const data = await response.json();
    const base = `http://127.0.0.1:8765/project/import/${encodeURIComponent(data.import_id)}`;
    const createdUrls: string[] = [];
    let released = false;
    const urlFor = (blob: Blob) => { const url = URL.createObjectURL(blob); createdUrls.push(url); return url; };
    const asset = (path: string) => fetchAsset(`${base}/asset?entry=${encodeURIComponent(path)}`);
    try {
      const document = data.project;
      // Decode every reference before replacing the current document. A failed
      // import leaves the existing editor and project identity intact.
      const cutterProject = document.cookie_cutter
        ? await restoreCutterProject(document.cookie_cutter, asset) : null;
      const concepts: ConceptIteration[] = [];
      for (const entry of document.concepts || []) {
        const blob = await asset(entry.path);
        const mask = entry.mask_path ? await asset(entry.mask_path) : undefined;
        const entrySourceKind: ConceptSourceKind = (entry as any).source_kind ?? (entry.prompt ? 'generated' : 'imported');
        concepts.push({ id: entry.id, blob, url: urlFor(blob), byteSize: blob.size,
          prompt: entry.prompt, sourceKind: entrySourceKind, view_plan: entry.view_plan, timestamp: entry.timestamp || 0,
          maskBlob: mask, maskUrl: mask ? urlFor(mask) : undefined, maskRevision: entry.mask_revision });
      }
      const meshes: MeshVersion[] = [];
      for (const entry of document.meshes || []) {
        const blob = await asset(entry.path);
        // The active viewport snapshot is newer than its last history-switch snapshot.
        const editPath = entry.id === document.active_mesh_id && data.file_entries.includes('sculpt/current.glb')
          ? 'sculpt/current.glb' : entry.edited_path;
        const edited = editPath ? await asset(editPath) : undefined;
        const preview = entry.preview_path ? await asset(entry.preview_path) : undefined;
        meshes.push({ id: entry.id, glbUrl: urlFor(blob), blob, byteSize: blob.size,
          editedBlob: edited, editedUrl: edited ? urlFor(edited) : undefined,
          previewUrl: preview ? urlFor(preview) : undefined, sourceConceptId: entry.source_concept_id,
          generation: entry.generation, camera: entry.camera, label: entry.label || `Version ${meshes.length + 1}`,
          timestamp: entry.timestamp || 0, vertexCount: entry.vertex_count, triangleCount: entry.triangle_count });
      }
      const source = document.source?.original ? await asset(document.source.original) : undefined;
      const history = data.file_entries.includes('sculpt/history.jsonl') ? await (await asset('sculpt/history.jsonl')).text() : null;
      const loadedMultiFiles: File[] = [];
      if (Array.isArray(document.multi_sources) && document.multi_sources.length > 0) {
        for (const entry of document.multi_sources) {
          const blob = await asset(entry.path);
          loadedMultiFiles.push(new File([blob], entry.name || entry.path.split('/').pop() || 'photo.png', {
            type: blob.type || 'image/png', lastModified: loadedMultiFiles.length }));
        }
      } else {
        const multiEntries = (data.file_entries || []).filter((e: string) => e.startsWith('multi/') && !e.endsWith('/'));
        for (const entryPath of multiEntries) {
          try {
            const blob = await asset(entryPath);
            const name = entryPath.split('/').pop() || 'photo.png';
            loadedMultiFiles.push(new File([blob], name, { type: blob.type || 'image/png' }));
          } catch {}
        }
      }
      const photoReviews: PhotoReview[] = [];
      for (const [index, source] of loadedMultiFiles.entries()) {
        const review = document.photo_review?.items?.[index];
        const selection = review?.selected_path ? await asset(review.selected_path) : undefined;
        photoReviews.push({ id: review?.id || `photo_${crypto.randomUUID()}`, source, manual: Boolean(review?.manual),
          selectedFile: selection ? new File([selection], 'subject.png', { type: 'image/png' }) : undefined });
      }
      await fetch(base, { method: 'DELETE' }).catch(() => {});
      released = true;
      // Replace the document only after every referenced asset has been read successfully.
      set({ documentSessionId: crypto.randomUUID(), cutterProject, projectName: document.name || file.name.replace(/\.genie3d$/i, ''), isCustomName: true, projectFilePath: '',
        currentRevision: document.revision || 0, savedRevision: document.revision || 0,
        isDirty: false, saveError: null, saveSuccessFeedback: false,
        conceptIterations: concepts, meshVersions: meshes, conceptIterationsCount: concepts.length, meshVersionsCount: meshes.length,
        activeConceptId: document.active_concept_id, activeMeshId: document.active_mesh_id,
        sourceAsset: source ? { blob: source, url: urlFor(source), byteSize: source.size, prompt: document.prompt } : null,
        multiFiles: loadedMultiFiles.length > 0 ? loadedMultiFiles : null,
        photoReviews,
        sculptHistoryRaw: history, sculptHistoryBytes: history ? new Blob([history]).size : 0,
        sculptEditsCount: history ? history.split('\n').filter(Boolean).length : 0,
        activeMeshBlobSupplier: null, collisionWarning: null, suggestedSaveName: null });
    } catch (error) {
      createdUrls.forEach(url => URL.revokeObjectURL(url));
      throw error;
    } finally {
      if (!released) await fetch(base, { method: 'DELETE' }).catch(() => {});
      void useMediaLibraryStore.getState().refresh();
    }
  },

  checkAutosaveRecovery: async () => {
    try {
      const folder = get().projectPath || '';
      const res = await fetch(`http://127.0.0.1:8765/project/library/autosave/check?folder=${encodeURIComponent(folder)}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.hasAutosave) {
        set({ recoveredSession: { path: data.path, name: data.name, modifiedAt: data.modifiedAt } });
      } else {
        set({ recoveredSession: null });
      }
    } catch { /* offline fallback */ }
  },

  discardAutosavedSession: async () => {
    try {
      const folder = get().projectPath || '';
      const fd = new FormData();
      fd.append('folder', folder);
      await fetch('http://127.0.0.1:8765/project/library/autosave/discard', { method: 'POST', body: fd });
      set({ recoveredSession: null });
    } catch (err) {
      console.warn('Discard autosave failed:', err);
    }
  },

  restoreAutosavedSession: async () => {
    const session = get().recoveredSession;
    if (!session) return;
    window.dispatchEvent(new CustomEvent('genie:open-saved-project', { detail: session.path }));
    set({ recoveredSession: null });
  },

  autoSaveProject: async () => {
    const state = get();
    if (state.isSaving || state.meshVersions.length === 0) return;
    try {
      const targetFolder = state.projectPath || '';
      const destPath = `${targetFolder}\\.autosave\\autosave.genie3d`;

      const fd = new FormData();
      if (state.includeSourcePrompt && state.photoReviews.length) {
        const response = await fetch('http://127.0.0.1:8765/project/format');
        if (!response.ok || (await response.json()).capabilities?.photo_review !== 1) return;
        for (const review of state.photoReviews) fd.append('multi_selection_files', review.selectedFile || new Blob(), 'selection.png');
      }
      fd.append('destination_path', destPath);
      fd.append('name', state.projectName || 'Autosave');
      fd.append('prompt', state.sourceAsset?.prompt || '');
      fd.append('include_source', String(state.includeSourcePrompt));
      fd.append('include_concepts', String(state.includeConceptIterations));
      fd.append('include_meshes', String(state.includeMeshVersions));
      fd.append('include_sculpt', String(state.includeSculptHistory));

      const sourceBlob = state.sourceAsset?.blob || state.sourceAsset?.file;
      if (state.includeSourcePrompt && sourceBlob) {
        fd.append('source_image', sourceBlob, 'original.png');
      }
      if (state.includeSourcePrompt && state.multiFiles && state.multiFiles.length > 0) {
        for (const file of state.multiFiles) {
          fd.append('multi_files', file, file.name);
        }
      }
      if (state.includeConceptIterations) {
        for (const [idx, concept] of state.conceptIterations.entries()) {
          const blob = concept.blob || await fetchAsset(concept.url);
          fd.append('concept_files', blob, `concept_${idx + 1}.png`);
          fd.append('concept_mask_files', concept.maskBlob || new Blob(), `mask_${idx + 1}.png`);
        }
      }
      if (state.includeMeshVersions) {
        for (const [idx, mesh] of state.meshVersions.entries()) {
          fd.append('mesh_files', mesh.blob || await fetchAsset(mesh.glbUrl), `mesh_${idx + 1}.glb`);
          fd.append('mesh_edit_files', mesh.editedBlob || new Blob(), `edited_${idx + 1}.glb`);
          fd.append('mesh_preview_files', mesh.previewUrl ? await fetchAsset(mesh.previewUrl) : new Blob(), `preview_${idx + 1}.png`);
        }
        if (state.activeMeshBlobSupplier) {
          fd.append('mesh_file', await state.activeMeshBlobSupplier(), 'current.glb');
        }
      }
      fd.append('project_state_json', JSON.stringify({
        revision: state.currentRevision,
        active_concept_id: state.activeConceptId,
        active_mesh_id: state.activeMeshId,
        photo_review: state.includeSourcePrompt && state.photoReviews.length ? { schema_version: 1,
          items: state.photoReviews.map((item, source_index) => ({ id: item.id, source_index, manual: item.manual })) } : undefined,
        concepts: state.includeConceptIterations ? state.conceptIterations.map(c => ({
          id: c.id, prompt: c.prompt, view_plan: c.view_plan, timestamp: c.timestamp, mask_revision: c.maskRevision,
        })) : [],
        meshes: state.includeMeshVersions ? state.meshVersions.map(m => ({
          id: m.id, source_concept_id: m.sourceConceptId, timestamp: m.timestamp,
          label: m.label, vertex_count: m.vertexCount, triangle_count: m.triangleCount,
          generation: m.generation, camera: m.camera,
        })) : [],
      }));
      if (state.includeSculptHistory && state.sculptHistoryRaw) {
        fd.append('sculpt_history_json', state.sculptHistoryRaw);
      }

      await fetch('http://127.0.0.1:8765/project/save', { method: 'POST', body: fd });
    } catch (err) {
      console.warn('Autosave background task skipped:', err);
    }
  },

  saveProject: async (isSaveAs = false) => {
    if (get().isSaving) return false;
    set({ isSaving: true, saveError: null, saveSuccessFeedback: false });
    try { await get().preserveEditor?.(); }
    catch (error) { set({ isSaving: false, saveError: String(error) }); return false; }
    const {
      projectName,
      suggestedSaveName,
      collisionWarning,
      projectPath,
      sourceAsset,
      conceptIterations,
      meshVersions,
      sculptHistoryRaw,
      includeSourcePrompt,
      includeConceptIterations,
      includeMeshVersions,
      includeSculptHistory,
      activeConceptId,
      activeMeshId,
      currentRevision: snapshotRevision,
      activeMeshBlobSupplier,
      photoReviews,
      multiFiles: multi,
      cutterProject,
      documentSessionId: snapshotSession,
      projectFilePath,
    } = get();

    set({ isSaving: true, saveError: null, saveSuccessFeedback: false });

    try {
      const effectiveName = (!isSaveAs && collisionWarning && suggestedSaveName)
        ? suggestedSaveName
        : projectName;

      let targetPath = `${projectPath}\\${effectiveName}.genie3d`;
      if (cutterProject && !isSaveAs && projectFilePath) targetPath = projectFilePath;

      if (isTauri() && (isSaveAs || !projectPath || (cutterProject && !projectFilePath))) {
        const chosen = await invoke<string | null>('pick_save_path', {
          defaultName: effectiveName,
          extension: 'genie3d',
          filterName: 'Genie3D Project (*.genie3d)',
          defaultFolder: projectPath || undefined,
        });
        if (!chosen) {
          set({ isSaving: false });
          return false;
        }
        targetPath = chosen;
      }

      // Older backends silently ignore unknown multipart fields; check before any write.
      const formatResponse = await fetch('http://127.0.0.1:8765/project/format');
      const format = formatResponse.ok ? await formatResponse.json() : null;
      if (format?.format_version !== 2) {
        throw new Error('Restart the backend to save complete generation history. No project was overwritten.');
      }
      if (cutterProject && format.capabilities?.cookie_cutter !== 1) {
        throw new Error('The backend needs the cookie cutter project update. Save your design JSON for now; no project was overwritten.');
      }
      if (includeSourcePrompt && photoReviews.some(item => item.selectedFile) && format.capabilities?.photo_review !== 1) {
        throw new Error('Restart the backend to save photo subject selections. No project was overwritten.');
      }
      if (includeMeshVersions && meshVersions.some(mesh => mesh.generation?.surface_document === true) && format.capabilities?.surface_controls !== 1) {
        throw new Error('Restart the updated backend to save editable surface controls. No project was overwritten.');
      }

      // Package real assets via FastAPI /project/save
      const fd = new FormData();
      fd.append('destination_path', targetPath);
      fd.append('name', targetPath.split(/[\\/]/).pop()!.replace(/\.genie3d$/i, ''));
      fd.append('prompt', sourceAsset?.prompt || '');
      fd.append('include_source', String(includeSourcePrompt));
      fd.append('include_concepts', String(includeConceptIterations));
      fd.append('include_meshes', String(includeMeshVersions));
      fd.append('include_sculpt', String(includeSculptHistory));

      const sourceBlob = sourceAsset?.blob || sourceAsset?.file;
      if (includeSourcePrompt && sourceBlob) {
        fd.append('source_image', sourceBlob, 'original.png');
      }
      if (includeSourcePrompt && multi && multi.length > 0) {
        for (const file of multi) {
          fd.append('multi_files', file, file.name);
        }
        for (const review of photoReviews) fd.append('multi_selection_files', review.selectedFile || new Blob(), 'selection.png');
      }
      if (includeConceptIterations) {
        for (const [idx, concept] of conceptIterations.entries()) {
          const blob = concept.blob || await fetchAsset(concept.url);
          fd.append('concept_files', blob, `concept_${idx + 1}.png`);
          fd.append('concept_mask_files', concept.maskBlob || new Blob(), `mask_${idx + 1}.png`);
        }
      }
      if (includeMeshVersions) {
        for (const [idx, mesh] of meshVersions.entries()) {
          fd.append('mesh_files', mesh.blob || await fetchAsset(mesh.glbUrl), `mesh_${idx + 1}.glb`);
          fd.append('mesh_edit_files', mesh.editedBlob || new Blob(), `edited_${idx + 1}.glb`);
          fd.append('mesh_preview_files', mesh.previewUrl ? await fetchAsset(mesh.previewUrl) : new Blob(), `preview_${idx + 1}.png`);
        }
        if (activeMeshBlobSupplier) {
          fd.append('mesh_file', await activeMeshBlobSupplier(), 'current.glb');
        }
      }
      fd.append('project_state_json', JSON.stringify({
        revision: snapshotRevision,
        cookie_cutter: cutterProject ? cutterProjectMetadata(cutterProject) : undefined,
        active_concept_id: activeConceptId,
        active_mesh_id: activeMeshId,
        photo_review: includeSourcePrompt && photoReviews.length ? { schema_version: 1,
          items: photoReviews.map((item, source_index) => ({ id: item.id, source_index, manual: item.manual })) } : undefined,
        concepts: includeConceptIterations ? conceptIterations.map(c => ({
          id: c.id, prompt: c.prompt, view_plan: c.view_plan, timestamp: c.timestamp, mask_revision: c.maskRevision,
        })) : [],
        meshes: includeMeshVersions ? meshVersions.map(m => ({
          id: m.id, source_concept_id: m.sourceConceptId, timestamp: m.timestamp,
          label: m.label, vertex_count: m.vertexCount, triangle_count: m.triangleCount,
          generation: m.generation,
          camera: m.camera,
        })) : [],
      }));
      if (cutterProject) for (const role of CUTTER_IMAGE_ROLES) {
        const image = cutterProject.images[role];
        if (image) fd.append('cutter_files', image.blob, `${role}.png`);
      }
      if (includeSculptHistory && sculptHistoryRaw) {
        fd.append('sculpt_history_json', sculptHistoryRaw);
      }

      const saveRes = await fetch('http://127.0.0.1:8765/project/save', { method: 'POST', body: fd });
      if (!saveRes.ok) throw new Error(`Project save failed (${saveRes.status}). Your changes are still unsaved.`);
      const result = await saveRes.json();
      if (result.status !== 'ok') throw new Error('The backend did not confirm the project was saved.');
      if (result.manifest?.format_version !== 2) throw new Error('Restart the backend to save complete generation history. This save was not confirmed by the current project format.');
      if (cutterProject && result.manifest?.required_capabilities?.cookie_cutter !== 1) throw new Error('The backend did not confirm the editable cutter was saved.');

      useProjectLibraryStore.getState().remember(result.path || result.file_path || targetPath);
      if (typeof useMediaLibraryStore !== 'undefined' && useMediaLibraryStore?.getState) void useMediaLibraryStore.getState().refresh();
      if (get().recoveredSession) void get().discardAutosavedSession();
      if (get().documentSessionId !== snapshotSession) { set({ isSaving: false }); return true; }
      set((state) => ({
        projectFilePath: result.path || result.file_path || targetPath,
        projectName: targetPath.split(/[\\/]/).pop()!.replace(/\.genie3d$/i, ''),
        projectPath: targetPath.replace(/[\\/][^\\/]+$/, ''),
        isSaving: false,
        savedRevision: snapshotRevision,
        isDirty: state.currentRevision !== snapshotRevision,
        saveSuccessFeedback: true,
        lastSavedAt: new Date().toLocaleTimeString(),
        collisionWarning: null,
      }));

      // Revert feedback tag after 2.5 seconds
      setTimeout(() => {
        set({ saveSuccessFeedback: false });
      }, 2500);

      return true;
    } catch (err) {
      console.error('Project save failure:', err);
      set({ isSaving: false, saveError: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  runExport: async (format, meshBlobSupplier, overrideUnits, unique = false) => {
    if (get().isExporting) return;
    const state = get();
    const controller = new AbortController();
    exportAbortController = controller;
    set({ isExporting: true, exportProgress: 0, exportStepIndex: 1,
      exportStatusLabel: 'Reading current mesh…', exportResult: null, exportError: null,
      stepTimes: { prep: '', repair: '', write: '', ready: '' } });
    try {
      if (!['glb', 'stl', 'obj', '3mf', 'fbx', 'ply'].includes(format)) throw new Error(`${format.toUpperCase()} export is not supported.`);
      const supplier = meshBlobSupplier || state.activeMeshBlobSupplier;
      const active = state.meshVersions.find(mesh => mesh.id === state.activeMeshId);
      const blob = supplier ? await supplier() : active?.editedBlob || active?.blob
        || (active ? await fetchAsset(active.editedUrl || active.glbUrl) : null);
      if (!blob?.size) throw new Error('Generate or open a mesh before exporting.');
      if (controller.signal.aborted) return;
      const stem = (state.exportFilename || state.projectName || 'model').replace(/\.[^.]+$/, '');
      if (!stem || /[<>:"/\\|?*]/.test(stem)) throw new Error('Enter a valid export filename.');
      const filename = `${stem}.${format}`;
      const form = new FormData();
      form.append('mesh', blob, 'current.glb');
      form.append('format', format);
      form.append('units', overrideUnits || state.exportUnits);
      form.append('repair', String(state.repairMesh));
      form.append('apply_transforms', String(state.applyTransforms));
      form.append('auto_level', String(state.autoLevelMesh));
      let exportDir = state.exportLocation;
      const isPlaceholder = !exportDir || exportDir.includes(' / ') || (!exportDir.startsWith('/') && !exportDir.match(/^[a-zA-Z]:/));
      if (isPlaceholder && state.projectPath && (state.projectPath.startsWith('/') || state.projectPath.match(/^[a-zA-Z]:/))) {
        exportDir = state.projectPath.replace(/[\\/]Projects[\\/]?$/i, '') + '\\Exports';
        set({ exportLocation: exportDir });
      }
      const fullDest = (!isPlaceholder && exportDir)
        ? `${exportDir.replace(/[\\/]$/, '')}\\${filename}`
        : (exportDir && (exportDir.startsWith('/') || exportDir.match(/^[a-zA-Z]:/)))
          ? `${exportDir.replace(/[\\/]$/, '')}\\${filename}`
          : filename;
      form.append('destination_path', fullDest);
      set({ exportProgress: 25, exportStepIndex: 2, exportFilename: filename, exportStatusLabel: 'Converting and writing mesh…' });
      let result;
      if (format === 'fbx') {
        const { exportNativeFbx } = await import('../features/save-export/nativeFbx');
        result = await exportNativeFbx(blob, fullDest, overrideUnits || state.exportUnits, controller.signal, unique);
      } else {
        const response = await fetch('http://127.0.0.1:8765/export/upload', {
          method: 'POST', body: form, signal: controller.signal,
        });
        result = await response.json();
        if (!response.ok) throw new Error(result.detail || result.error || `Export failed (${response.status}).`);
      }
      if (result.status !== 'completed' || !result.path || !(result.size_bytes > 0)) throw new Error('Export did not confirm a written file.');
      if (result.path && isPlaceholder) {
        const parentDir = result.path.replace(/[\\/][^\\/]+$/, '');
        set({ exportLocation: parentDir });
      }
      if (controller.signal.aborted) return;
      set({ exportProgress: 90, exportStepIndex: 3, exportStatusLabel: 'Verifying saved file…' });
      if (isTauri() && !await invoke<boolean>('check_file_exists', { path: result.path })) throw new Error('The exported file could not be found on disk.');
      if (controller.signal.aborted) return;
      const saved: ExportResult = { filename: unique ? result.path.split(/[\\/]/).pop() || filename : filename,
        path: result.path, sizeMb: result.size_bytes / (1024 * 1024),
        durationSec: result.duration_sec, format: format.toUpperCase() };
      set({ isExporting: false, exportProgress: 100, exportStepIndex: 4,
        exportFilename: filename, exportStatusLabel: 'Export complete', exportResult: saved });
      return saved;
    } catch (error) {
      if (!controller.signal.aborted) set({ isExporting: false, exportResult: null, exportError: String(error) });
    } finally {
      if (exportAbortController === controller) exportAbortController = null;
    }
  },

  cancelExport: () => {
    if (exportAbortController) {
      exportAbortController.abort();
      exportAbortController = null;
    }
    set({ isExporting: false, exportProgress: 0, exportStepIndex: 0 });
  },

  openExportedFolder: async () => {
    set({ exportError: null });
    try {
      if (!isTauri()) throw new Error('Open Folder is available in the desktop app.');
      const path = get().exportResult?.path;
      if (!path) throw new Error('Export the mesh successfully before opening its folder.');
      await invoke('open_in_explorer', { path });
    } catch (error) { set({ exportError: String(error) }); }
  },

  launchSlicerWithExport: async () => {
    set({ exportError: null });
    try {
      if (!isTauri()) throw new Error('Launching a slicer is available in the desktop app.');
      const state = get();
      const slicer = state.slicers.find(item => item.id === state.selectedSlicerId);
      if (!slicer?.installed || !slicer.path) throw new Error('The selected slicer has not been located. Use Browse or Rescan in Send to Slicer.');
      if (!state.exportResult?.path) throw new Error('Export the mesh successfully before opening it in a slicer.');
      await invoke('launch_slicer', { executablePath: slicer.path, filePath: state.exportResult.path });
    } catch (error) { set({ exportError: String(error) }); }
  },
  }));
};

export const useProjectStore = createProjectStore();
