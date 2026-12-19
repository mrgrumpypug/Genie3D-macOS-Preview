import { useState, useEffect, useCallback } from 'react';
import { useDevStore } from '../store/useDevStore';
import { DEFAULT_SURFACE_OPTIONS } from '../features/surfaces/types';
import type { SurfaceOptions } from '../features/surfaces/types';

export type HardwareTier = 'High' | 'Medium' | 'Low' | 'Unknown';
export type StandardPresetTier = 'Low' | 'Medium' | 'High' | 'Ultra';
export type PresetTier = StandardPresetTier | 'Custom';

export interface GenSettingsState {
  octree: number;
  steps: number;
  guidance: number;
}

export const PRESET_VALUES: Record<StandardPresetTier, GenSettingsState> = {
  Low: { octree: 128, steps: 20, guidance: 5.0 },
  Medium: { octree: 256, steps: 30, guidance: 5.5 },
  High: { octree: 384, steps: 40, guidance: 6.0 },
  Ultra: { octree: 512, steps: 50, guidance: 7.0 },
};

export const PHOTO_SETTINGS = {
  defaultSettings: { octree: 256, steps: 40, guidance: 6.0 },
  storageKey: 'genie3d.photo-geometry-settings.v1',
};

export function useGenerationSettings(initial?: { steps: number; guidance: number; octree_res: number; generate_texture: boolean; cadfit?: boolean; surface_finish?: boolean; surface_finish_options?: SurfaceOptions; advanced_pbr?: boolean; semantic_materials?: boolean },
  options: { defaultSettings?: GenSettingsState; storageKey?: string } = {}) {
  const geometryStorageKey = options.storageKey ?? 'genie3d.geometry-settings.v1';
  const legacyGeneration = useDevStore(state => state.legacyGeneration);
  const getSaved = (key: string, def: boolean) => {
    try {
      if (localStorage.getItem('rememberSettings') === 'true') {
        const val = localStorage.getItem(key);
        if (val !== null) return val === 'true';
      }
    } catch { }
    return def;
  };

  const [rememberSettings, setRememberSettings] = useState(() => {
    try { return localStorage.getItem('rememberSettings') === 'true'; } catch { return false; }
  });
  const [generateTexture, setGenerateTex] = useState(() => initial?.generate_texture ?? getSaved('generateTexture', false));
  const [cadfit, setCadfitValue] = useState(() => initial?.cadfit ?? getSaved('cadfit', false));
  const [surfaceFinish, setSurfaceFinishValue] = useState(() => !cadfit && (initial?.surface_finish ?? getSaved('surfaceFinish', false)));
  const [surfaceOptions, setSurfaceOptions] = useState<SurfaceOptions>(() => {
    if (initial?.surface_finish_options) return initial.surface_finish_options;
    try {
      const saved = JSON.parse(localStorage.getItem('surfaceOptions') || 'null');
      if (localStorage.getItem('rememberSettings') === 'true' && saved?.version === 1 &&
        Number.isFinite(saved.strength) && saved.strength >= 0 && saved.strength <= 1 &&
        Number.isFinite(saved.detail) && saved.detail >= 0 && saved.detail <= 1) return saved;
    } catch { /* Keep explicit defaults. */ }
    return { ...DEFAULT_SURFACE_OPTIONS };
  });
  const setCadfit: typeof setCadfitValue = value => {
    const next = typeof value === 'function' ? value(cadfit) : value; setCadfitValue(next); if (next) setSurfaceFinishValue(false);
  };
  const setSurfaceFinish = (value: boolean) => { setSurfaceFinishValue(value); if (value) setCadfitValue(false); };
  const [advancedPbr, setAdvancedPbr] = useState(() => initial?.advanced_pbr ?? getSaved('advancedPbr', false));
  const [semanticMaterials, setSemanticMaterials] = useState(() => initial?.semantic_materials ?? getSaved('semanticMaterials', false));
  const [modelVersion, setModelVersion] = useState<'2.1' | '2.0'>(() => {
    try {
      if (localStorage.getItem('rememberSettings') === 'true') {
        const saved = localStorage.getItem('modelVersion');
        if (saved === '2.0' || saved === '2.1') return saved;
      }
    } catch { }
    return '2.1';
  });

  // Generation Settings State
  const [hwTier, setHwTier] = useState<HardwareTier>('Unknown');
  const [genSettings, setGenSettings] = useState<GenSettingsState>(() => {
    if (initial) return { steps: initial.steps, guidance: initial.guidance, octree: initial.octree_res };
    try {
      const saved = JSON.parse(localStorage.getItem(geometryStorageKey) || 'null');
      if (saved && Number.isInteger(saved.octree) && saved.octree >= 128 && saved.octree <= 512 && saved.octree % 64 === 0 &&
          Number.isFinite(saved.steps) && saved.steps >= 1 && saved.steps <= 100 &&
          Number.isFinite(saved.guidance) && saved.guidance >= 0 && saved.guidance <= 20) return saved;
    } catch { /* Use the explicit quality default when storage is unavailable. */ }
    return { ...(options.defaultSettings ?? PRESET_VALUES.High) };
  });
  const matchingPreset = (['Low', 'Medium', 'High', 'Ultra'] as StandardPresetTier[]).find(t =>
    PRESET_VALUES[t].steps === genSettings.steps &&
    PRESET_VALUES[t].guidance === genSettings.guidance);
  const [activePreset, setActivePreset] = useState<PresetTier>(matchingPreset || 'Custom');

  useEffect(() => {
    try { localStorage.setItem(geometryStorageKey, JSON.stringify(genSettings)); } catch { /* optional storage */ }
  }, [genSettings, geometryStorageKey]);

  const handleSelectPreset = (tier: PresetTier) => {
    setActivePreset(tier);
    if (tier !== 'Custom') {
      setGenSettings(previous => ({ ...previous, steps: PRESET_VALUES[tier].steps, guidance: PRESET_VALUES[tier].guidance }));
    }
  };

  const handleSliderChange = (field: keyof GenSettingsState, val: number) => {
    setGenSettings(prev => {
      const next = { ...prev, [field]: val };
      const matchingTier = (['Low', 'Medium', 'High', 'Ultra'] as StandardPresetTier[]).find(
        t =>
          PRESET_VALUES[t].steps === next.steps &&
          PRESET_VALUES[t].guidance === next.guidance
      );
      setActivePreset(matchingTier || 'Custom');
      return next;
    });
  };
  const [basRelief, setBasRelief] = useState(() => getSaved('basRelief', false));
  const [basReliefScale, setBasReliefScale] = useState(0.015);
  const [enhancementMode, setEnhancementMode] = useState<'depth_bas_relief' | 'normal_transplant'>('normal_transplant');
  const [integrationMethod, setIntegrationMethod] = useState<'frankot_chellappa' | 'wei_klette' | 'poisson_dct'>('wei_klette');
  const [wkLambda, setWkLambda] = useState(0.5);
  const [wkMu, setWkMu] = useState(0.5);
  const [meshUpscale, setMeshUpscale] = useState(() => getSaved('meshUpscale', false));
  const [meshUpscaleLevel, setMeshUpscaleLevel] = useState(1);
  const [autoDisplacement, setAutoDisplacement] = useState(true);

  useEffect(() => {
    try {
      localStorage.setItem('rememberSettings', String(rememberSettings));
      if (rememberSettings) {
        localStorage.setItem('generateTexture', String(generateTexture));
        localStorage.setItem('cadfit', String(cadfit));
        localStorage.setItem('surfaceFinish', String(surfaceFinish));
        localStorage.setItem('surfaceOptions', JSON.stringify(surfaceOptions));
        localStorage.setItem('advancedPbr', String(advancedPbr));
        localStorage.setItem('semanticMaterials', String(semanticMaterials));
        localStorage.setItem('meshUpscale', String(meshUpscale));
        localStorage.setItem('basRelief', String(basRelief));
        localStorage.setItem('modelVersion', modelVersion);
      } else {
        localStorage.removeItem('generateTexture');
        localStorage.removeItem('cadfit');
        localStorage.removeItem('surfaceFinish');
        localStorage.removeItem('surfaceOptions');
        localStorage.removeItem('advancedPbr');
        localStorage.removeItem('semanticMaterials');
        localStorage.removeItem('meshUpscale');
        localStorage.removeItem('basRelief');
        localStorage.removeItem('modelVersion');
      }
    } catch { }
  }, [rememberSettings, generateTexture, cadfit, surfaceFinish, surfaceOptions, advancedPbr, semanticMaterials, meshUpscale, basRelief, modelVersion]);

  // Fetch Hardware Defaults with Reconnection Listener
  const fetchHardware = useCallback(() => {
    fetch('http://127.0.0.1:8765/hardware')
      .then(res => res.json())
      .then(data => {
        setHwTier(data.tier);
      })
      .catch(err => {
        console.warn("Could not fetch hardware info", err);
      });
  }, []);

  useEffect(() => {
    fetchHardware();
    const handleReconnected = () => {
      console.log('[SegmentView] Backend reconnected, refreshing hardware...');
      fetchHardware();
    };
    window.addEventListener('genie3d:api-reconnected', handleReconnected);
    return () => window.removeEventListener('genie3d:api-reconnected', handleReconnected);
  }, [fetchHardware]);

  return { cadfit, setCadfit, surfaceFinish, setSurfaceFinish, surfaceOptions, setSurfaceOptions, advancedPbr, setAdvancedPbr, semanticMaterials, setSemanticMaterials, rememberSettings, setRememberSettings, generateTexture, setGenerateTex, modelVersion: legacyGeneration ? modelVersion : '2.1' as const, setModelVersion, hwTier, setHwTier, genSettings, setGenSettings, activePreset, setActivePreset, handleSelectPreset, handleSliderChange, basRelief, setBasRelief, basReliefScale, setBasReliefScale, enhancementMode, setEnhancementMode, integrationMethod, setIntegrationMethod, wkLambda, setWkLambda, wkMu, setWkMu, meshUpscale, setMeshUpscale, meshUpscaleLevel, setMeshUpscaleLevel, autoDisplacement, setAutoDisplacement };
}

export function generationParameters(settings: ReturnType<typeof useGenerationSettings>) {
  return {
    steps: settings.genSettings.steps, guidance: settings.genSettings.guidance,
    octree_res: settings.genSettings.octree, generate_texture: settings.generateTexture, cadfit: settings.cadfit,
    surface_finish: settings.surfaceFinish, surface_finish_options: settings.surfaceOptions,
    advanced_pbr: settings.advancedPbr, semantic_materials: settings.semanticMaterials,
    bas_relief: settings.basRelief, bas_relief_scale: settings.basReliefScale,
    enhancement_mode: settings.enhancementMode, integration_method: settings.integrationMethod,
    wk_lambda: settings.wkLambda, wk_mu: settings.wkMu,
    mesh_upscale: settings.meshUpscale, mesh_upscale_level: settings.meshUpscaleLevel,
    auto_displacement: settings.autoDisplacement,
  };
}
export type GenerationParameters = ReturnType<typeof generationParameters>;
