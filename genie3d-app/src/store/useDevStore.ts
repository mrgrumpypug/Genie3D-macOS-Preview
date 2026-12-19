import { create } from 'zustand';
import { readDocumentPreferences, saveDocumentPreferences } from '../features/documents/preferences';

const laserPreference = 'genie3d:legacy_laser_animation';
function readLegacyLaser() {
  try { return localStorage.getItem(laserPreference) === '1'; }
  catch { return false; }
}

export type EraserMethod = 'manifold-csg' | 'voxel-sdf' | 'dynamic-clip';
export type SegmentationEngineId =
  | 'birefnet_general'
  | 'studio_delta'
  | 'hybrid_rmbg_sam21'
  | 'grounded_sam21'
  | 'mobilesam'
  | 'depth_guided'
  | 'rmbg_standard'
  | 'sam3'
  | 'samurai'
  | 'panoptic';

export type ExtractionStrategy = 'whole-object' | 'multi-part';

export interface DiagnosticsMetrics {
  validation?: 'unchecked' | 'checking' | 'checked' | 'empty' | 'inconclusive';
  collapsedFacesCount?: number;
  invalidFacesCount?: number;
  lastOpTimeMs: number;
  triangleCount: number;
  vertexCount: number;
  isManifold: boolean;
  hasHoles: boolean;
  openEdgesCount?: number;
  duplicateEdgesCount?: number;
}

export interface DevStoreState {
  experimentalDocumentDock: boolean;
  setExperimentalDocumentDock: (enabled: boolean) => void;
  showBatchCornerButton: boolean;
  setShowBatchCornerButton: (visible: boolean) => void;
  legacyGeneration: boolean;
  setLegacyGeneration: (enabled: boolean) => void;
  legacyLaser: boolean;
  setLegacyLaser: (enabled: boolean) => void;
  experimentalTools: boolean;
  setExperimentalTools: (enabled: boolean) => void;
  experimentalFusionAssembly: boolean;
  setExperimentalFusionAssembly: (enabled: boolean) => void;
  fluidEraser: boolean;
  fluidScreenSize: boolean;
  fluidHoldToDeepen: boolean;
  fluidDepth: number;
  fluidSegments: number;
  fluidBusy: boolean;
  fluidStatus: string;
  setFluidOptions: (options: Partial<Pick<DevStoreState, 'fluidEraser' | 'fluidScreenSize' | 'fluidHoldToDeepen' | 'fluidDepth' | 'fluidSegments'>>) => void;
  setFluidActivity: (busy: boolean, status: string) => void;
  isDevModalOpen: boolean;
  activeMethod: EraserMethod;
  brushRadius: number;
  showWireframe: boolean;
  // Engine-specific parameters
  voxelResolution: number;       // e.g., 32, 64, 128
  csgSegments: number;           // Brush sphere polygon resolution
  preserveUVs: boolean;
  // Live diagnostic metrics
  metrics: DiagnosticsMetrics;

  // Segmentation Lab parameters
  segEngine: string;
  segMode: ExtractionStrategy;
  fillCavities: boolean;
  stripShadows: boolean;
  smoothBoundaries: boolean;
  alphaThreshold: number;
  maxHoleArea: number;
  minIslandArea: number;
  enableTieredSegmentation: boolean;

  setDevModalOpen: (open: boolean) => void;
  setActiveMethod: (method: EraserMethod) => void;
  setBrushRadius: (radius: number) => void;
  setWireframe: (show: boolean) => void;
  setVoxelResolution: (res: number) => void;
  setCsgSegments: (segs: number) => void;
  setPreserveUVs: (preserve: boolean) => void;
  setMetrics: (metrics: Partial<DiagnosticsMetrics>) => void;

  // Segmentation actions
  setSegEngine: (engine: string) => void;
  setSegMode: (mode: ExtractionStrategy) => void;
  setFillCavities: (fill: boolean) => void;
  setStripShadows: (strip: boolean) => void;
  setSmoothBoundaries: (smooth: boolean) => void;
  setAlphaThreshold: (thresh: number) => void;
  setMaxHoleArea: (area: number) => void;
  setMinIslandArea: (area: number) => void;
  setEnableTieredSegmentation: (enabled: boolean) => void;
}

export const useDevStore = create<DevStoreState>((set) => ({
  experimentalDocumentDock: readDocumentPreferences().dock,
  setExperimentalDocumentDock: enabled => { saveDocumentPreferences({ dock: enabled }); set({ experimentalDocumentDock: enabled }); },
  showBatchCornerButton: false,
  setShowBatchCornerButton: (visible) => set({ showBatchCornerButton: visible }),
  legacyGeneration: false,
  setLegacyGeneration: (enabled) => set({ legacyGeneration: enabled }),
  legacyLaser: readLegacyLaser(),
  setLegacyLaser: enabled => {
    try {
      if (enabled) localStorage.setItem(laserPreference, '1');
      else localStorage.removeItem(laserPreference);
    } catch { /* The preference still works for this session. */ }
    set({ legacyLaser: enabled });
  },
  experimentalTools: false,
  setExperimentalTools: enabled => set({ experimentalTools: enabled }),
  experimentalFusionAssembly: false,
  setExperimentalFusionAssembly: (enabled) => set({ experimentalFusionAssembly: enabled }),
  fluidEraser: false,
  fluidScreenSize: true,
  fluidHoldToDeepen: false,
  fluidDepth: 0.65,
  fluidSegments: 32,
  fluidBusy: false,
  fluidStatus: 'Ready',
  setFluidOptions: (options) => set(options),
  setFluidActivity: (fluidBusy, fluidStatus) => set({ fluidBusy, fluidStatus }),
  isDevModalOpen: false,
  activeMethod: 'manifold-csg',
  brushRadius: 0.15,
  showWireframe: false,
  voxelResolution: 64,
  csgSegments: 16,
  preserveUVs: true,
  metrics: {
    validation: 'unchecked',
    lastOpTimeMs: 0,
    triangleCount: 0,
    vertexCount: 0,
    isManifold: false,
    hasHoles: false,
    openEdgesCount: 0,
    duplicateEdgesCount: 0,
  },

  // Segmentation Lab initial state (BiRefNet General as default to preserve plinths/pedestals)
  segEngine: 'birefnet_general',
  segMode: 'whole-object',
  fillCavities: true,
  stripShadows: true,
  smoothBoundaries: true,
  alphaThreshold: 16,
  maxHoleArea: 50000,
  minIslandArea: 2000,
  enableTieredSegmentation: (() => {
    try {
      return localStorage.getItem('enableTieredSegmentation') === 'true';
    } catch {
      return false;
    }
  })(),

  setDevModalOpen: (open) => set({ isDevModalOpen: open }),
  setActiveMethod: (method) => set({ activeMethod: method }),
  setBrushRadius: (brushRadius) => set({ brushRadius }),
  setWireframe: (showWireframe) => set({ showWireframe }),
  setVoxelResolution: (voxelResolution) => set({ voxelResolution }),
  setCsgSegments: (csgSegments) => set({ csgSegments }),
  setPreserveUVs: (preserveUVs) => set({ preserveUVs }),
  setMetrics: (newMetrics) =>
    set((state) => {
      const metrics = { ...state.metrics, ...(newMetrics.isManifold !== undefined ? { validation: 'checked' as const, collapsedFacesCount: 0, invalidFacesCount: 0 } : {}), ...newMetrics };
      if (metrics.validation === 'checked' && metrics.collapsedFacesCount && !metrics.invalidFacesCount) metrics.validation = 'inconclusive';
      return { metrics };
    }),

  setSegEngine: (segEngine) => set({ segEngine }),
  setSegMode: (segMode) => set({ segMode }),
  setFillCavities: (fillCavities) => set({ fillCavities }),
  setStripShadows: (stripShadows) => set({ stripShadows }),
  setSmoothBoundaries: (smoothBoundaries) => set({ smoothBoundaries }),
  setAlphaThreshold: (alphaThreshold) => set({ alphaThreshold }),
  setMaxHoleArea: (maxHoleArea) => set({ maxHoleArea }),
  setMinIslandArea: (minIslandArea) => set({ minIslandArea }),
  setEnableTieredSegmentation: (enableTieredSegmentation) => {
    try {
      localStorage.setItem('enableTieredSegmentation', String(enableTieredSegmentation));
    } catch {}
    set({ enableTieredSegmentation });
  },
}));
