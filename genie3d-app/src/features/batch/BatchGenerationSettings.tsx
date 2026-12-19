import { useEffect, useState } from 'react';
import { InferenceSettingsControls, ResolutionSettingsControls, settingsSelectStyle } from '../../components/GeometrySettingsControls';
import { GenerationModelSelect, PipelineToggle } from '../../components/GenerationSettingsLayout';
import { generationLayout } from '../../components/generationLayout';
import { batchRequest, type BatchCapacity } from './batchApi';
import { useDevStore } from '../../store/useDevStore';
import { simultaneousWorkerLimit, type BatchReviewDraft } from './batchReviewModel';
import './batchReview.css';

export function BatchGenerationSettings({ draft, onChange: change, capacity, disabled = false, locked = false, menuActions = [] }: {
  draft: BatchReviewDraft;
  onChange: (update: (draft: BatchReviewDraft) => BatchReviewDraft) => void;
  capacity: BatchCapacity | null;
  disabled?: boolean;
  locked?: boolean;
  menuActions?: { label: string; disabled?: boolean; onClick: () => void }[];
}) {
  const experimentalTools = useDevStore(state => state.experimentalTools);
  const simultaneousLimit = simultaneousWorkerLimit(capacity);
  const canSimultaneous = simultaneousLimit >= 2;
  const effectiveMode = draft.mode === 'parallel' && (canSimultaneous || draft.manualOverride) ? 'parallel' : 'tandem';
  return (
    <>
      <div className="br-settings-heading"><strong style={{ fontSize: 14 }}>Batch generation settings</strong><details className="br-settings-menu"><summary aria-label="Settings menu">Menu</summary><div><label className="br-field">Collection name<input disabled={disabled} style={settingsSelectStyle} maxLength={120} value={draft.name} onChange={event => change(value => ({ ...value, name: event.target.value }))} /></label>
        {menuActions.map(action => <button key={action.label} type="button" className="btn btn-ghost" disabled={action.disabled} onClick={event => {
          event.currentTarget.closest('details')?.removeAttribute('open');
          action.onClick();
        }}>{action.label}</button>)}
      </div></details></div>
    <fieldset disabled={disabled} style={generationLayout.fieldset}>
      <GenerationModelSelect label="Shape model" />
      {!locked && draft.kind === 'prompts' && <label className="br-field">Concept image model<select style={settingsSelectStyle} value={draft.settings.concept_model} onChange={event => change(value => ({ ...value, settings: { ...value.settings, concept_model: event.target.value } }))}><option value="flux2-klein-4b">FLUX.2 klein 4B</option><option value="flux2-klein-9b">FLUX.2 klein 9B</option></select></label>}
      <ResolutionSettingsControls value={draft.settings.octree_res} onChange={value => change(previous => ({ ...previous, settings: { ...previous.settings, octree_res: value } }))} />
      <div style={{ fontSize: 12, fontWeight: 600 }}>Hunyuan generation</div>
      <InferenceSettingsControls value={draft.settings} onChange={(field, value) => change(previous => ({ ...previous, settings: { ...previous.settings, [field]: value } }))} />
      <details className="br-pipeline-options"><summary>Pipeline options</summary>{experimentalTools && <PipelineToggle label="CADFit" checked={draft.settings.cadfit} onChange={() => change(value => ({ ...value, settings: { ...value.settings, cadfit: !value.settings.cadfit } }))} />}<PipelineToggle label="UV textures" checked={draft.settings.generate_texture} onChange={() => change(value => ({ ...value, settings: { ...value.settings, generate_texture: !value.settings.generate_texture } }))} /></details>
      <div className="br-processing-panel">
        <div className="br-processing-label">PROCESSING</div>
        <div className="br-mode" role="group" aria-label="Processing mode">
          <button className="btn btn-ghost" type="button" aria-pressed={effectiveMode === 'tandem'} onClick={() => change(value => ({ ...value, mode: 'tandem' }))}>Tandem</button>
          <button className="btn btn-ghost" type="button" disabled={!canSimultaneous && !draft.manualOverride} aria-pressed={effectiveMode === 'parallel'} title={canSimultaneous ? `Run up to ${simultaneousLimit} 3D models at once` : 'Current GPU memory supports 1 worker at these settings'} onClick={() => change(value => ({ ...value, mode: 'parallel', workers: Math.max(2, simultaneousLimit || 2) }))}>Simultaneous</button>
        </div>
        <p className="br-capacity" role="status" title={capacity?.message}>
          {!capacity
            ? 'Checking hardware capacity…'
            : canSimultaneous
              ? effectiveMode === 'parallel'
                ? `Up to ${simultaneousLimit} models at once on this GPU`
                : `Sequential · GPU supports up to ${simultaneousLimit} simultaneously`
              : 'Sequential only · GPU memory fits 1 worker at current settings'}
        </p>
      </div>
    </fieldset>
    </>
  );
}

export function PromptBatchGenerationSettings({ draft, onChange }: {
  draft: BatchReviewDraft;
  onChange: (update: (draft: BatchReviewDraft) => BatchReviewDraft) => void;
}) {
  const [result, setResult] = useState<{ settings: BatchReviewDraft['settings']; capacity: BatchCapacity | null }>();
  const capacity = result?.settings === draft.settings ? result.capacity : null;
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ input_kind: 'prompts', stage: 'mesh',
      ...Object.fromEntries(Object.entries(draft.settings).map(([key, value]) => [key, String(value)])),
    });
    const timer = setTimeout(() => {
      void batchRequest<BatchCapacity>(`/capacity?${query}`, { signal: controller.signal })
        .then(value => { if (!controller.signal.aborted) setResult({ settings: draft.settings, capacity: value }); })
        .catch(() => { if (!controller.signal.aborted) setResult({ settings: draft.settings, capacity: null }); });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [draft.settings]);
  return <details className="batch-generation-settings"><summary>Generation settings</summary>
    <BatchGenerationSettings draft={draft} onChange={onChange} capacity={capacity} />
  </details>;
}
