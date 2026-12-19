import { useDevStore } from '../../store/useDevStore';

export function FluidEraserControls() {
  const state = useDevStore();
  const set = state.setFluidOptions;
  return <div style={{ padding: 10, borderRadius: 6, border: '1px solid #34546b', background: '#102332', display: 'grid', gap: 9, fontSize: 11 }}>
    <label style={{ display: 'flex', gap: 7, alignItems: 'center', color: '#bae6fd' }}>
      <input type="checkbox" checked={state.fluidEraser} onChange={e => set({ fluidEraser: e.target.checked })} />
      Fluid beta — Method A
    </label>
    <div style={{ color: '#94a3b8', lineHeight: 1.5 }}>
      {state.fluidEraser && state.activeMethod !== 'manifold-csg'
        ? 'Select Method A to use Fluid beta. B and C keep their legacy behavior.'
        : 'Surface projection · background cutting · one drag, one undo. Turn off to compare Legacy.'}
    </div>
    {state.fluidEraser && <fieldset disabled={state.fluidBusy} style={{ border: 0, padding: 0, margin: 0, display: 'grid', gap: 8 }}>
      <label><input type="checkbox" checked={state.fluidScreenSize} onChange={e => set({ fluidScreenSize: e.target.checked })} /> Keep brush size on screen</label>
      <label><input type="checkbox" checked={state.fluidHoldToDeepen} onChange={e => set({ fluidHoldToDeepen: e.target.checked })} /> Hold still to deepen</label>
      <span style={{ color: '#94a3b8' }}>Hold: starts after 0.45 s, stops at 2 radii. Move to restart.</span>
      <label>Initial depth: {Math.round(state.fluidDepth * 100)}% of radius
        <input aria-label="Fluid initial depth" type="range" min="0.1" max="1" step="0.05" value={state.fluidDepth} onChange={e => set({ fluidDepth: Number(e.target.value) })} style={{ width: '100%' }} />
      </label>
      <label>Fluid cut quality
        <select aria-label="Fluid cut quality" value={state.fluidSegments} onChange={e => set({ fluidSegments: Number(e.target.value) })} style={{ marginLeft: 8, background: '#1e293b', color: '#e2e8f0' }}>
          <option value={16}>16 — compare legacy facets</option>
          <option value={24}>24 — fast</option>
          <option value={32}>32 — balanced</option>
          <option value={48}>48 — fine</option>
          <option value={64}>64 — finest, slower</option>
        </select>
      </label>
    </fieldset>}
    {state.fluidEraser && <div role="status" style={{ color: state.fluidBusy ? '#fbbf24' : '#bae6fd', lineHeight: 1.5 }}>{state.fluidStatus}</div>}
  </div>;
}
