import { useId, useState } from 'react';
import type { CSSProperties } from 'react';
import { PRESET_VALUES } from './useGenerationSettings';
import type { GenSettingsState, PresetTier, StandardPresetTier } from './useGenerationSettings';
import { SettingsTipIcon } from './SettingsTipPopup';

const tiers: PresetTier[] = ['Low', 'Medium', 'High', 'Ultra', 'Custom'];
const labelStyle: CSSProperties = { fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', letterSpacing: '.7px', textTransform: 'uppercase' };
export const settingsSelectStyle: CSSProperties = { width: '100%', padding: '7px 10px', borderRadius: 8, background: 'rgba(15,23,42,.75)', color: 'var(--text-primary)', border: '1px solid rgba(59,130,246,.35)', fontSize: 12, colorScheme: 'dark' };
const disclosureStyle: CSSProperties = { fontSize: 11, color: 'var(--text-muted)', cursor: 'pointer', padding: '9px 0' };

export function SettingsRange({ label, value, min, max, step = 1, onChange, tip }: {
  label: string; value: number; min: number; max: number; step?: number; onChange: (value: number) => void; tip?: 'octree' | 'steps' | 'guidance';
}) {
  const id = useId();
  return <div style={{ margin: '9px 0 12px' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><label htmlFor={id} style={labelStyle}>{label}</label>{tip && <SettingsTipIcon tipKey={tip} />}</div>
    <input id={id} type="range" min={min} max={max} step={step} value={value} onChange={event => onChange(Number(event.target.value))}
      style={{ width: '100%', marginTop: 10, background: `linear-gradient(to right, #3B82F6 ${(value-min)/(max-min)*100}%, #1e293b 0%)` }} />
    <div style={{ textAlign: 'right', fontSize: 11, color: 'var(--text-dim)' }}>{step < 1 ? value.toFixed(1) : value}</div>
  </div>;
}

export function InferenceSettingsControls({ value, onChange }: { value: Pick<GenSettingsState, 'steps' | 'guidance'>; onChange: (field: 'steps' | 'guidance', value: number) => void }) {
  const id = useId();
  const preset = tiers.find(tier => tier !== 'Custom' && PRESET_VALUES[tier].steps === value.steps && PRESET_VALUES[tier].guidance === value.guidance) ?? 'Custom';
  const [custom, setCustom] = useState(preset === 'Custom');
  const [expanded, setExpanded] = useState(false);
  return <div>
    <label htmlFor={id} style={labelStyle}>Generation presets</label>
    <select id={id} value={custom ? 'Custom' : preset} style={{ ...settingsSelectStyle, marginTop: 6 }} onChange={event => {
      const tier = event.target.value as PresetTier;
      setCustom(tier === 'Custom');
      if (tier === 'Custom') setExpanded(true);
      else { onChange('steps', PRESET_VALUES[tier].steps); onChange('guidance', PRESET_VALUES[tier].guidance); }
    }}>{tiers.map(tier => <option key={tier}>{tier}</option>)}</select>
    <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary style={disclosureStyle}>More settings</summary>
      <SettingsRange label="Inference steps" tip="steps" min={10} max={75} value={value.steps} onChange={next => { setCustom(true); onChange('steps', next); }} />
      <SettingsRange label="Guidance scale" tip="guidance" min={1} max={10} step={.5} value={value.guidance} onChange={next => { setCustom(true); onChange('guidance', next); }} />
    </details>
  </div>;
}

export function ResolutionSettingsControls({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const matching = (tiers.filter(tier => tier !== 'Custom') as StandardPresetTier[]).find(tier => PRESET_VALUES[tier].octree === value) ?? 'Custom';
  const [custom, setCustom] = useState(matching === 'Custom');
  const [expanded, setExpanded] = useState(false);
  return <div>
    <div style={{ ...labelStyle, marginBottom: 6 }}>Mesh resolution</div>
    <div role="group" aria-label="Mesh resolution" style={{ display: 'flex', padding: 3, borderRadius: 9, background: 'rgba(15,23,42,.75)', border: '1px solid rgba(59,130,246,.35)' }}>
      {tiers.map(tier => <button key={tier} type="button" aria-pressed={(custom ? 'Custom' : matching) === tier} onClick={() => {
        setCustom(tier === 'Custom');
        if (tier === 'Custom') setExpanded(true); else onChange(PRESET_VALUES[tier].octree);
      }} style={{ flex: 1, minWidth: 0, padding: '7px 0', border: 0, borderRadius: 6, fontSize: 10, cursor: 'pointer', color: (custom ? 'Custom' : matching) === tier ? '#fff' : 'var(--text-muted)', background: (custom ? 'Custom' : matching) === tier ? 'rgba(59,130,246,.35)' : 'transparent' }}>{tier}</button>)}
    </div>
    <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary style={disclosureStyle}>More settings <span style={{ float: 'right', color: 'var(--text-dim)' }}>{value}</span></summary>
      <SettingsRange label="Octree resolution" tip="octree" min={128} max={512} step={64} value={value} onChange={next => { setCustom(true); onChange(next); }} />
    </details>
  </div>;
}

export function GeometrySettingsControls({ value, onChange }: { value: GenSettingsState; onChange: (field: keyof GenSettingsState, value: number) => void }) {
  return <>
    <ResolutionSettingsControls value={value.octree} onChange={next => onChange('octree', next)} />
    <InferenceSettingsControls value={value} onChange={onChange} />
  </>;
}
