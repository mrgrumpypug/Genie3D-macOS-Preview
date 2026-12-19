import { PipelineToggle } from './GenerationSettingsLayout';
import { SettingsTipIcon } from './SettingsTipPopup';
import { materialReadiness } from './materialReadiness';
import type { MaterialCapability } from './materialReadiness';

export function SemanticMaterialsToggle({ checked, onChange, capability, failed }: {
  checked: boolean;
  onChange: () => void;
  capability?: MaterialCapability;
  failed: boolean;
}) {
  const readiness = materialReadiness(capability, failed);
  return <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
    <PipelineToggle label="Semantic Materials" checked={checked} onChange={onChange}
      disabled={!checked && !readiness.ready} title={readiness.description}
      description={`Reconstruction · ${readiness.label}`} experimental />
    <SettingsTipIcon tipKey="semantic-materials" />
  </div>;
}
