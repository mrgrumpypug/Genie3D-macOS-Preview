import { useEffect, useRef, useState } from 'react';
import { useProjectStore } from '../../store/useProjectStore';
import { colorHex, dataImage, hexColor, loadImage, materialRequest, SEMANTIC_MATERIAL_PRESETS, waitForMaterials } from './materialClient';
import type { MaterialDocument, MaterialRegion, MaterialSurfaceHit, MaterialStroke } from './materialClient';
import './materials.css';
import { MaterialReferenceInput } from './MaterialReferenceInput';

interface Props {
  modelUrl: string;
  onPreview: (url: string) => void;
  onKeep: (blob: Blob, url: string) => void;
  onClose: () => void;
  onSurfaceBrush: (brush: ((hit: MaterialSurfaceHit) => void) | null) => void;
}

export function MaterialEditor({ modelUrl, onPreview, onKeep, onClose, onSurfaceBrush }: Props) {
  const [document, setDocument] = useState<MaterialDocument | null>(null);
  const fusionSource = useProjectStore(state => state.meshVersions.find(mesh => mesh.id === state.activeMeshId)?.generation?.reconstruction_id);
  const [blob, setBlob] = useState<Blob>();
  const [reference, setReference] = useState<File>();
  const [referenceLoading, setReferenceLoading] = useState(false);
  const [selected, setSelected] = useState(0);
  const [regions, setRegions] = useState<MaterialRegion[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('Reading materials…');
  const [error, setError] = useState('');
  const [atlasSize, setAtlasSize] = useState(0);
  const [brush, setBrush] = useState<'pick' | 'include' | 'exclude'>('pick');
  const [radius, setRadius] = useState(8);
  const [maskDirty, setMaskDirty] = useState(false);
  const [hasProposal, setHasProposal] = useState(false);
  const [rebuildTopology, setRebuildTopology] = useState(true);
  const canvas = useRef<HTMLCanvasElement>(null);
  const labels = useRef<HTMLCanvasElement | null>(null);
  const image = useRef<HTMLImageElement | null>(null);
  const drawing = useRef(false);
  const request = useRef<AbortController | null>(null);
  const alive = useRef(true);
  const history = useRef<Blob[]>([]);
  const historyIndex = useRef(-1);
  const ownedUrls = useRef<string[]>([]);
  const [historyPosition, setHistoryPosition] = useState({ index: -1, count: 0 });
  const [before, setBefore] = useState(false);
  const [surfaceBrush, setSurfaceBrush] = useState(false);
  const [surfaceStrokeCount, setSurfaceStrokeCount] = useState(0);
  const strokes = useRef<MaterialStroke[]>([]);
  const keptUrl = useRef<string | undefined>(undefined);
  const [alignment, setAlignment] = useState<{ camera: Record<string, unknown>; preview: string; reference: string }>();
  const [adjustments, setAdjustments] = useState({ yaw: 0, pitch: 0, distance: 1, x: 0, y: 0 });
  const baseCamera = useRef<Record<string, unknown> | undefined>(undefined);
  const usesFusionViews = typeof fusionSource === 'string' && !reference && !alignment;
  const latestUrl = useRef(modelUrl);
  const inspectionEpoch = useRef(0);

  const inspect = async (asset: Blob, signal?: AbortSignal) => {
    const epoch = ++inspectionEpoch.current;
    const form = new FormData();
    form.append('mesh', asset, 'mesh.glb');
    try {
      const result: MaterialDocument = await materialRequest('inspect', form, signal);
      if (!alive.current || inspectionEpoch.current !== epoch) return;
      setDocument(result); setRegions(result.regions); setSelected(result.regions[0]?.id ?? 0);
      setMessage('Material proposal. Check the reference and hidden surfaces.');
    } catch (reason) {
      if (signal?.aborted || !alive.current || inspectionEpoch.current !== epoch) return;
      setDocument(null); setRegions([]); setMessage(usesFusionViews
        ? 'Rebuild materials from the saved Fusion photos. Geometry will be reused.'
        : 'Rebuild materials from the reference image.');
      if (reason instanceof Error && !reason.message.includes('no editable material reconstruction')) setError(reason.message);
    }
    setMaskDirty(false);
  };

  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(modelUrl, { signal: controller.signal });
        if (!response.ok) throw new Error('The current model could not be read');
        const asset = await response.blob();
        if (!alive.current) return;
        setBlob(asset); history.current = [asset]; historyIndex.current = 0;
        setHistoryPosition({ index: 0, count: 1 });
        await inspect(asset, controller.signal);
      } catch (reason) { if (!controller.signal.aborted && alive.current) setError(String(reason)); }
    })();
    return () => {
      alive.current = false; controller.abort(); request.current?.abort();
      for (const url of ownedUrls.current) if (url !== keptUrl.current) URL.revokeObjectURL(url);
    };
  }, [modelUrl]);

  useEffect(() => {
    if (!surfaceBrush || busy || before || !selected || !document) { onSurfaceBrush(null); return; }
    onSurfaceBrush(hit => {
      if (strokes.current.length >= 256) return;
      const last = strokes.current.at(-1);
      if (last && last.face === hit.face && last.position.every((value, index) => Math.abs(value-hit.position[index]) < hit.extent*.002)) return;
      strokes.current.push({ face: hit.face, position: hit.position, radius: hit.extent*radius/512, region: selected });
      setSurfaceStrokeCount(strokes.current.length);
    });
    return () => onSurfaceBrush(null);
  }, [surfaceBrush, busy, before, selected, radius, document, onSurfaceBrush]);

  useEffect(() => {
    if (!document) return;
    let cancelled = false;
    void (async () => {
      const [source, mask] = await Promise.all([loadImage(dataImage(document.images.reference)),
        loadImage(dataImage(document.images.reference_regions))]);
      if (cancelled) return;
      image.current = source;
      const maskCanvas = window.document.createElement('canvas');
      maskCanvas.width = mask.width; maskCanvas.height = mask.height;
      maskCanvas.getContext('2d')!.drawImage(mask, 0, 0);
      labels.current = maskCanvas;
      redraw();
    })().catch(reason => { if (!cancelled) setError(String(reason)); });
    return () => { cancelled = true; };
  }, [document]);

  const redraw = () => {
    const target = canvas.current, source = image.current, mask = labels.current;
    if (!target || !source || !mask) return;
    target.width = source.width; target.height = source.height;
    const ctx = target.getContext('2d')!;
    ctx.drawImage(source, 0, 0);
    const pixels = mask.getContext('2d')!.getImageData(0, 0, mask.width, mask.height);
    for (let offset = 0; offset < pixels.data.length; offset += 4) {
      const id = pixels.data[offset] + pixels.data[offset + 1] * 256;
      pixels.data[offset] = 60; pixels.data[offset + 1] = 190; pixels.data[offset + 2] = 255;
      pixels.data[offset + 3] = id === selected ? 100 : 0;
    }
    const overlay = window.document.createElement('canvas');
    overlay.width = source.width; overlay.height = source.height;
    overlay.getContext('2d')!.putImageData(pixels, 0, 0);
    ctx.drawImage(overlay, 0, 0);
  };
  useEffect(redraw, [selected]);

  const paint = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!labels.current || !document || busy) return;
    const box = event.currentTarget.getBoundingClientRect();
    const x = Math.floor((event.clientX-box.left)/box.width*labels.current.width);
    const y = Math.floor((event.clientY-box.top)/box.height*labels.current.height);
    const ctx = labels.current.getContext('2d')!;
    if (brush === 'pick') {
      if (!drawing.current) return;
      const pixel = ctx.getImageData(Math.max(0, x), Math.max(0, y), 1, 1).data;
      setSelected(pixel[0]+pixel[1]*256); return;
    }
    if (!drawing.current || !selected) return;
    const pixels = ctx.getImageData(0, 0, labels.current.width, labels.current.height);
    for (let yy = Math.max(0, y-radius); yy < Math.min(labels.current.height, y+radius+1); yy++) {
      for (let xx = Math.max(0, x-radius); xx < Math.min(labels.current.width, x+radius+1); xx++) {
        if ((xx-x)**2+(yy-y)**2 > radius**2) continue;
        const offset = (yy*labels.current.width+xx)*4;
        const old = pixels.data[offset]+pixels.data[offset+1]*256;
        if (brush === 'exclude' && old !== selected) continue;
        const id = brush === 'include' ? selected : 0;
        pixels.data[offset] = id%256; pixels.data[offset+1] = Math.floor(id/256);
        pixels.data[offset+2] = 0; pixels.data[offset+3] = 255;
      }
    }
    ctx.putImageData(pixels, 0, 0); setMaskDirty(true); redraw();
  };

  const operation = async (action: 'reconstruct' | 'revise') => {
    if (!blob || busy || referenceLoading) return;
    const controller = new AbortController(); request.current = controller;
    const requestId = crypto.randomUUID();
    setBusy(true); setError('');
    try {
      const form = new FormData(); form.append('mesh', blob, 'mesh.glb'); form.append('request_id', requestId);
      form.append('rebuild_topology', rebuildTopology ? 'true' : 'false');
      if (action === 'reconstruct') {
        const currentProject = useProjectStore.getState();
        const currentMesh = currentProject.meshVersions.find(item => item.id === currentProject.activeMeshId);
        const sourceJob = currentMesh?.glbUrl.match(/\/download\/([a-fA-F0-9-]{8,36})(?:$|\?)/)?.[1];
        const fusionSource = currentMesh?.generation?.reconstruction_id;
        const reuseFusion = !reference && !alignment && typeof fusionSource === 'string';
        if (sourceJob || reuseFusion) form.append('source_job', reuseFusion ? fusionSource : sourceJob!);
        if (reuseFusion) {
          form.append('use_fusion_sources', 'true'); form.append('atlas_size', String(atlasSize));
        } else {
        let source: Blob | undefined = reference;
        if (!source && document) source = await (await fetch(dataImage(document.images.reference))).blob();
        if (!source) {
          const state = useProjectStore.getState();
          const mesh = state.meshVersions.find(item => item.id === state.activeMeshId);
          const concept = state.conceptIterations.find(item => item.id === mesh?.sourceConceptId)
            ?? state.conceptIterations.find(item => item.id === state.activeConceptId);
          source = concept?.maskBlob ?? concept?.blob ?? state.sourceAsset?.blob ?? state.sourceAsset?.file;
          if (!source && (concept?.maskUrl ?? concept?.url ?? state.sourceAsset?.url)) {
            source = await (await fetch(concept?.maskUrl ?? concept?.url ?? state.sourceAsset!.url!)).blob();
          }
        }
        if (!source) throw new Error('Choose the matching reference image');
        form.append('reference', source, 'reference.png'); form.append('atlas_size', String(atlasSize));
        if (alignment) form.append('camera', JSON.stringify(alignment.camera));
        }
      } else {
        form.append('changes', JSON.stringify(regions.map(region => ({ id: region.id, name: region.name, overrides: region.overrides }))));
        form.append('strokes', JSON.stringify(strokes.current));
        if (maskDirty && labels.current) {
          const mask = await new Promise<Blob | null>(resolve => labels.current!.toBlob(resolve, 'image/png'));
          if (mask) form.append('regions', mask, 'regions.png');
        }
      }
      setMessage(action === 'reconstruct' ? 'Preparing material reconstruction…' : 'Updating material regions…');
      const job = await materialRequest(action, form, controller.signal);
      if (controller.signal.aborted) {
        void fetch(`http://127.0.0.1:8765/jobs/${encodeURIComponent(job.job_id)}/cancel`, { method: 'POST' });
        return;
      }
      const result = await waitForMaterials(job.job_id, message => { if (alive.current) setMessage(message); }, controller.signal);
      if (!alive.current) return;
      history.current = history.current.slice(0, historyIndex.current+1); history.current.push(result);
      historyIndex.current++;
      strokes.current = []; setSurfaceStrokeCount(0);
      await showRevision(result);
    } catch (reason) {
      if (controller.signal.aborted) void fetch(`http://127.0.0.1:8765/jobs/${requestId}/cancel`, { method: 'POST' }).catch(() => {});
      if (alive.current) setError(reason instanceof Error ? reason.message : String(reason));
    }
    finally { if (alive.current) setBusy(false); request.current = null; }
  };

  const showRevision = async (result: Blob) => {
    const url = URL.createObjectURL(result); ownedUrls.current.push(url); latestUrl.current = url;
    setBlob(result); setBefore(false); setHasProposal(historyIndex.current > 0); onPreview(url);
    setHistoryPosition({ index: historyIndex.current, count: history.current.length });
    await inspect(result);
  };
  const region = regions.find(item => item.id === selected);
  const update = (change: Partial<MaterialRegion['overrides']>) => setRegions(values => values.map(value =>
    value.id === selected ? { ...value, overrides: { ...value.overrides, ...change } } : value));
  const presetClass = region
    ? ('material_class' in region.overrides
        ? (region.overrides.material_class ?? '')
        : (region.material_class && region.material_class !== 'unclassified' ? region.material_class : ''))
    : '';
  const selectedPreset = SEMANTIC_MATERIAL_PRESETS.find(item => item.id === presetClass);
  const presetDefaultRelief = selectedPreset?.relief ?? 0;
  const activeColor = region ? (region.overrides.base_color ?? region.base_color) : [200, 200, 200];
  const canUseCleanColor = Boolean(
    region?.clean_color
    && region.clean_color.length >= 3
    && activeColor.length >= 3
    && region.clean_color.slice(0, 3).some((channel, index) => Math.round(channel) !== Math.round(activeColor[index])),
  );

  const align = async () => {
    if (!blob || busy || referenceLoading) return;
    setBusy(true); setError('');
    const controller = new AbortController(); request.current = controller;
    try {
      let source: Blob | undefined = reference;
      if (!source && document) source = await (await fetch(dataImage(document.images.reference))).blob();
      if (!source) {
        const state = useProjectStore.getState();
        const mesh = state.meshVersions.find(item => item.id === state.activeMeshId);
        const concept = state.conceptIterations.find(item => item.id === mesh?.sourceConceptId);
        source = concept?.maskBlob ?? concept?.blob ?? state.sourceAsset?.blob ?? state.sourceAsset?.file;
      }
      if (!source) throw new Error('Choose the matching reference image to align');
      const form = new FormData(); form.append('mesh', blob, 'mesh.glb'); form.append('reference', source, 'reference.png');
      if (baseCamera.current) { form.append('camera', JSON.stringify(baseCamera.current)); form.append('adjustments', JSON.stringify(adjustments)); }
      setMessage('Aligning reference camera…');
      const result = await materialRequest('alignment', form, controller.signal);
      if (!alive.current) return;
      if (!baseCamera.current) baseCamera.current = result.camera;
      setAlignment(result); setMessage('Compare the reference and shape. Adjust alignment if needed.');
    } catch (reason) { if (alive.current) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (alive.current) setBusy(false); request.current = null; }
  };

  return <aside className="material-editor" aria-label="Materials">
    <div className="material-editor-heading"><strong>Materials</strong><button disabled={busy} onClick={() => { onPreview(modelUrl); onClose(); }} aria-label="Close materials">×</button></div>
    <p role="status">{message}</p>
    {usesFusionViews && <p>Uses the saved Fusion photos and cameras. Choose another reference to override them.</p>}
    {error && <p role="alert" className="material-error">{error}</p>}
    <MaterialReferenceInput value={reference} disabled={busy} onLoadingChange={setReferenceLoading} onChange={file => {
      setReference(file); setAlignment(undefined); baseCamera.current = undefined;
      setAdjustments({ yaw: 0, pitch: 0, distance: 1, x: 0, y: 0 }); setError('');
    }} />
    <button disabled={busy || referenceLoading || !blob} onClick={() => void align()}>Check camera alignment</button>
    {alignment && <fieldset disabled={busy}><legend>Reference alignment</legend>
      <div className="material-alignment"><img src={dataImage(alignment.preview)} alt="Shape alignment" /><img src={dataImage(alignment.reference)} alt="Reference overlay" /></div>
      {(['yaw', 'pitch', 'distance', 'x', 'y'] as const).map(key => <label key={key}>{({ yaw: 'Turn', pitch: 'Tilt', distance: 'Distance', x: 'Horizontal', y: 'Vertical' })[key]}
        <input type="range" value={adjustments[key]} min={key === 'distance' ? .6 : key === 'yaw' ? -180 : key === 'pitch' ? -45 : -.2}
          max={key === 'distance' ? 1.8 : key === 'yaw' ? 180 : key === 'pitch' ? 45 : .2} step={key === 'yaw' || key === 'pitch' ? 1 : .01}
          onChange={event => setAdjustments(value => ({ ...value, [key]: Number(event.target.value) }))} /></label>)}
      <button onClick={() => void align()}>Update alignment preview</button>
    </fieldset>}
    <div className="material-editor-row"><label>Atlas<select value={atlasSize} disabled={busy} onChange={event => setAtlasSize(Number(event.target.value))}>
      <option value={0}>Auto</option>
      {[1024, 2048, 4096].map(value => <option key={value} value={value}>{value} px</option>)}</select></label>
      <button disabled={busy || referenceLoading || !blob} onClick={() => void operation('reconstruct')}>Rebuild materials</button></div>
    <label className="material-editor-checkbox">
      <input type="checkbox" checked={rebuildTopology} disabled={busy} onChange={event => setRebuildTopology(event.target.checked)} />
      <span>Rebuild 3D topology</span>
    </label>
    {document && <>
      <p>{Math.round(document.coverage.observed_fraction*100)}% observed · {Math.round(document.coverage.inferred_fraction*100)}% inferred</p>
      <label>Surface region<select disabled={busy} value={selected} onChange={event => setSelected(Number(event.target.value))}>
        <option value={0}>Choose a region</option>{regions.map(value => <option key={value.id} value={value.id}>
          {value.name}{value.material_label ? ` (${value.material_label})` : value.material_class && value.material_class !== 'unclassified' ? ` (${value.material_class})` : ''}{value.origin === 'inferred' ? ' · inferred' : ''}
        </option>)}</select></label>
      <canvas ref={canvas} aria-label="Reference region correction" onPointerDown={event => {
        drawing.current = true; event.currentTarget.setPointerCapture(event.pointerId); paint(event);
      }} onPointerMove={paint} onPointerUp={() => { drawing.current = false; }} onPointerCancel={() => { drawing.current = false; }} />
      <div className="material-editor-row">{(['pick', 'include', 'exclude'] as const).map(value =>
        <button key={value} disabled={busy} aria-pressed={brush === value} onClick={() => setBrush(value)}>{value === 'pick' ? 'Pick' : value === 'include' ? 'Include' : 'Exclude'}</button>)}</div>
      <label>Brush size<input type="range" min={2} max={32} value={radius} onChange={event => setRadius(Number(event.target.value))} /></label>
      <button disabled={busy || !selected} aria-pressed={surfaceBrush} onClick={() => setSurfaceBrush(value => !value)}>Brush this region on model</button>
      {surfaceBrush && <p>Left-drag to assign this region. Hold the wheel and drag to orbit. Right-drag to pan. {surfaceStrokeCount} pending strokes.</p>}
      {region && <fieldset disabled={busy}><legend>{region.name}</legend>
        <label>Region name<input value={region.name} maxLength={120} onChange={event => setRegions(values => values.map(value =>
          value.id === selected ? { ...value, name: event.target.value } : value))} /></label>
        <label>Material preset<select aria-label="Material preset" value={selectedPreset ? selectedPreset.id : ''} onChange={event => {
          const nextClass = event.target.value;
          if (!nextClass) {
            update({ material_class: undefined, clean_mode: undefined });
            return;
          }
          const preset = SEMANTIC_MATERIAL_PRESETS.find(item => item.id === nextClass);
          if (!preset) return;
          update({
            material_class: preset.id,
            roughness: preset.roughness,
            metallic: preset.metallic,
            opacity: preset.opacity,
            relief: preset.relief,
            clean_mode: true,
            base_color: region.overrides.base_color ?? region.clean_color ?? region.base_color,
          });
        }}>
          <option value="">Custom / Auto</option>
          {SEMANTIC_MATERIAL_PRESETS.map(preset => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
        </select></label>
        <label>Color<input type="color" value={colorHex(activeColor.slice(0, 3))} onChange={event => update({ base_color: hexColor(event.target.value) })} /></label>
        {canUseCleanColor && (
          <button type="button" className="material-editor-subtle" onClick={() => update({ base_color: region.clean_color, clean_mode: true })}>
            Clean reference color
          </button>
        )}
        {(['roughness', 'metallic'] as const).map(key => <label key={key}>{key === 'roughness' ? 'Roughness' : 'Metallic'}
          <input type="range" min={0} max={1} step={.01} value={region.overrides[key] ?? region[key] ?? selectedPreset?.[key] ?? (key === 'metallic' ? 0 : .6)}
            onChange={event => update({ [key]: Number(event.target.value) })} /></label>)}
        <label>3D surface relief<input type="range" aria-label="Surface relief" min={0} max={1} step={0.05}
          value={region.overrides.relief ?? region.relief ?? presetDefaultRelief}
          onChange={event => update({ relief: Number(event.target.value) })} /></label>
        <button type="button" onClick={() => setRegions(values => values.map(value => value.id === selected ? { ...value, overrides: {} } : value))}>Reset region</button>
      </fieldset>}
      <button disabled={busy || !selected} onClick={() => void operation('revise')}>Apply corrections</button>
    </>}
    <div className="material-editor-row">
      <button disabled={busy || historyPosition.index <= 0} onClick={() => { historyIndex.current--; void showRevision(history.current[historyIndex.current]); }}>Undo</button>
      <button disabled={busy || historyPosition.index >= historyPosition.count-1} onClick={() => { historyIndex.current++; void showRevision(history.current[historyIndex.current]); }}>Redo</button>
      <button disabled={!hasProposal || busy} aria-pressed={before} onClick={() => { setBefore(value => !value); onPreview(before ? latestUrl.current : modelUrl); }}>{before ? 'Show result' : 'Show before'}</button>
    </div>
    {busy ? <button onClick={() => request.current?.abort()}>Cancel operation</button> : <button disabled={!hasProposal || !blob} onClick={() => {
      keptUrl.current = latestUrl.current; onKeep(blob!, latestUrl.current); onClose();
    }}>Keep this version</button>}
  </aside>;
}
