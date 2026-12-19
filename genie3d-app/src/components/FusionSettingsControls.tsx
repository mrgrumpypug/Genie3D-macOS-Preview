import { GenerationModelSelect, PipelineToggle } from './GenerationSettingsLayout';
import { InferenceSettingsControls, ResolutionSettingsControls } from './GeometrySettingsControls';
import type { useGenerationSettings } from './useGenerationSettings';
import { useMaterialCapabilities } from './useMaterialCapabilities';
import { SemanticMaterialsToggle } from './SemanticMaterialsToggle';
import { SurfaceFinishToggle } from '../features/surfaces/SurfaceFinishToggle';
import { useDevStore } from '../store/useDevStore';

export type PhotoInferenceSettings = { steps: number; guidance: number };
export function FusionSettingsControls({ settings, photos, applyToAll, setApplyToAll, overrides, setOverride, legacy, fusion25, setFusion25 }: {
  settings: ReturnType<typeof useGenerationSettings>;
  photos: { key: string; name: string; preview?: string }[];
  applyToAll: boolean; setApplyToAll: (value: boolean) => void;
  overrides: Record<string, PhotoInferenceSettings>;
  setOverride: (key: string, value: PhotoInferenceSettings) => void;
  legacy: boolean; fusion25: boolean; setFusion25: (value: boolean) => void;
}) {
  const { capabilities, failed } = useMaterialCapabilities();
  const experimentalTools = useDevStore(state => state.experimentalTools);
  return <>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
      <strong style={{ fontSize: 14 }}>Genie Fusion Settings</strong>
      <details style={{ position: 'relative' }}>
        <summary aria-label="Settings menu" style={{ cursor: 'pointer', fontSize: 11, color: 'var(--text-muted)' }}>Menu</summary>
        <div style={{ position: 'absolute', right: 0, top: 24, width: 210, zIndex: 5, padding: 12, background: 'var(--bg-panel)', border: '1px solid var(--border)', borderRadius: 8, boxShadow: '0 8px 24px #0008' }}>
          <label style={{ display: 'flex', gap: 8, fontSize: 12 }}><input type="checkbox" checked={settings.rememberSettings} onChange={event => settings.setRememberSettings(event.target.checked)} />Remember my 3D options</label>
        </div>
      </details>
    </div>
    <GenerationModelSelect />
    <ResolutionSettingsControls value={settings.genSettings.octree} onChange={value => settings.handleSliderChange('octree', value)} />
    <div style={{ fontSize: 12, fontWeight: 600 }}>Hunyuan generation</div>
    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
      <input type="checkbox" checked={applyToAll} onChange={event => setApplyToAll(event.target.checked)} style={{ accentColor: '#3b82f6' }} />Apply to all images
    </label>
    {applyToAll ? <InferenceSettingsControls value={settings.genSettings} onChange={settings.handleSliderChange} /> :
      photos.map((photo, index) => <details key={photo.key} style={{ border: '1px solid var(--border)', padding: '0 10px', borderRadius: 8 }}>
        <summary style={{ cursor: 'pointer', padding: '10px 0', fontSize: 12 }}>
          {photo.preview && <img src={photo.preview} alt="" style={{ width: 28, height: 28, objectFit: 'contain', verticalAlign: 'middle', margin: '0 8px', borderRadius: 4 }} />}
          Image {index + 1}<span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 10, color: 'var(--text-dim)', marginTop: 4 }}>{photo.name}</span>
        </summary>
        <InferenceSettingsControls value={overrides[photo.key] ?? settings.genSettings} onChange={(field, value) => setOverride(photo.key, { steps: (overrides[photo.key] ?? settings.genSettings).steps, guidance: (overrides[photo.key] ?? settings.genSettings).guidance, [field]: value })} />
      </details>)}
    <div style={{ color: 'var(--text-dim)', fontSize: 11, lineHeight: 1.5 }}>Fusion automatically chooses up to four shape candidates. Image settings apply when that photo is selected; all photos contribute evidence.</div>
    <details>
      <summary style={{ cursor: 'pointer', fontSize: 12, padding: '8px 0' }}>Pipeline options</summary>
      <div style={{ fontSize: 11, color: 'var(--text-dim)', lineHeight: 1.5, marginBottom: 12 }}>Depth Anything 3 estimates cameras and depth from all photos, then Fusion combines compatible surfaces.</div>
      {legacy && <label style={{ display: 'flex', gap: 8, fontSize: 12, marginBottom: 12 }}><input type="checkbox" checked={fusion25} onChange={event => setFusion25(event.target.checked)} />Fusion 2.5 surface transfer</label>}
      {experimentalTools && <><PipelineToggle label="CADFit" description="Fit geometric structure before texturing · up to 10 min" checked={settings.cadfit} onChange={() => settings.setCadfit(value => !value)} />
      <SurfaceFinishToggle checked={settings.surfaceFinish} onChange={settings.setSurfaceFinish}
        options={settings.surfaceOptions} onOptions={settings.setSurfaceOptions} /></>}
      <PipelineToggle label="Photo textures" description="Project photo colour onto the reconstructed surface" checked={settings.generateTexture} onChange={() => settings.setGenerateTex(value => !value)} />
      <SemanticMaterialsToggle checked={settings.semanticMaterials} onChange={() => settings.setSemanticMaterials(value => !value)}
        capability={capabilities?.semantic_materials} failed={failed} />
    </details>
  </>;
}
