import { settingsSelectStyle } from './GeometrySettingsControls';


export function GenerationModelSelect({ label = 'Fusion shape model' }: { label?: string }) {
  return <label style={{ fontSize: 11, color: 'var(--text-muted)', letterSpacing: '.7px' }}>MODEL
    <select aria-label={label} value="2.1" style={{ ...settingsSelectStyle, marginTop: 6 }} onChange={() => {}}><option value="2.1">Hunyuan3D 2.1</option></select>
  </label>;
}

export function PipelineToggle({ label, description, checked, onChange, disabled = false, title, experimental = false }: {
  label: string; description?: string; checked: boolean; onChange: () => void;
  disabled?: boolean; title?: string; experimental?: boolean;
}) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} onClick={onChange}
    disabled={disabled} title={title}
    style={{ display: 'flex', gap: 10, alignItems: 'center', width: '100%', padding: 0, marginBottom: 14, background: 'transparent', border: 0, cursor: 'pointer', textAlign: 'left' }}>
    <span aria-hidden="true" style={{ position: 'relative', width: 40, height: 22, borderRadius: 11, flexShrink: 0, background: checked ? 'var(--blue-500)' : 'var(--border)' }}>
      <span style={{ position: 'absolute', top: 3, left: checked ? 21 : 3, width: 16, height: 16, borderRadius: '50%', background: '#fff', transition: 'left .2s' }} />
    </span>
    <span><span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: checked ? 'var(--blue-300)' : 'var(--text-muted)' }}>{label}
      {experimental && <span style={{ fontSize: 9, fontWeight: 700, textTransform: 'uppercase', padding: '1px 5px', borderRadius: 4, color: '#93C5FD', background: 'rgba(59,130,246,.16)' }}>Experimental</span>}</span>
      {description && <span role={experimental ? 'status' : undefined} style={{ display: 'block', fontSize: 11, lineHeight: 1.4, color: 'var(--text-dim)', marginTop: 2 }}>{description}</span>}</span>
  </button>;
}
