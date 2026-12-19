import { useEffect, useState } from 'react';
import { PipelineToggle } from '../../components/GenerationSettingsLayout';
import type { SurfaceOptions } from './types';

export function SurfaceFinishToggle({ checked, onChange, options, onOptions }: {
  checked: boolean; onChange: (value: boolean) => void; options: SurfaceOptions; onOptions: (value: SurfaceOptions) => void;
}) {
  const [readiness, setReadiness] = useState<{ available: boolean; reason?: string }>();
  useEffect(() => {
    let active = true; let request: AbortController | undefined;
    const load = () => {
      request?.abort(); request = new AbortController();
      fetch('http://127.0.0.1:8765/surfaces/capabilities', { signal: request.signal })
        .then(async response => { if (!response.ok) throw new Error('Surface backend unavailable'); return response.json(); })
        .then(value => { if (active) setReadiness(value); })
        .catch(error => { if (active && error.name !== 'AbortError') setReadiness({ available: false, reason: 'Start the updated backend to use Surface finish.' }); });
    };
    load(); window.addEventListener('genie3d:api-reconnected', load);
    return () => { active = false; request?.abort(); window.removeEventListener('genie3d:api-reconnected', load); };
  }, []);
  const unavailable = !readiness?.available;
  return <div className="surface-finish-setting">
    <PipelineToggle label="Surface finish" checked={checked} onChange={() => { if (checked || !unavailable) onChange(!checked); }}
      experimental
      disabled={unavailable && !checked}
      description={unavailable ? readiness?.reason || 'Checking surface tools…' : 'Rebuild clean surfaces with editable controls'} />
    {checked && <details style={{ margin: '0 0 10px 12px', fontSize: 12 }}>
      <summary>Surface options</summary>
      <label style={{ display: 'grid', gap: 4, marginTop: 10 }}>Finish strength · {Math.round(options.strength * 100)}%
        <input aria-label="Finish strength" type="range" min="0" max="1" step=".05" value={options.strength}
          onChange={event => onOptions({ ...options, strength: Number(event.target.value) })} /></label>
      <label style={{ display: 'grid', gap: 4, marginTop: 10 }}>Detail preservation · {Math.round(options.detail * 100)}%
        <input aria-label="Detail preservation" type="range" min="0" max="1" step=".05" value={options.detail}
          onChange={event => onOptions({ ...options, detail: Number(event.target.value) })} /></label>
    </details>}
  </div>;
}
