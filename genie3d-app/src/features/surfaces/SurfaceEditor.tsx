import { useEffect, useMemo, useRef, useState } from 'react';
import { useViewportEdits } from '../../store/useViewportEdits';
import { inspectSurface, rebuildSurface, surfaceRequest } from './client';
import { SurfaceView } from './SurfaceView';
import type { SelectionKind, TransformKind } from './SurfaceView';
import { selectionMeasure } from './evaluate';
import { DEFAULT_SURFACE_OPTIONS } from './types';
import type { SurfaceDocument, SurfaceOperation, SurfaceOptions, Vec3 } from './types';
import './surface.css';

interface Props { modelUrl: string; originalUrl?: string; onKeep: (blob: Blob, editable: boolean) => void; onClose: () => void }

export default function SurfaceEditor({ modelUrl, originalUrl, onKeep, onClose }: Props) {
  const [document, setDocument] = useState<SurfaceDocument | null>(null), [selected, setSelected] = useState<number[]>([]);
  const [selectionKind, setSelectionKind] = useState<SelectionKind>('points'), [tool, setTool] = useState<TransformKind>('move');
  const [axis, setAxis] = useState('free'), [snap, setSnap] = useState(0), [symmetry, setSymmetry] = useState('none');
  const [snapControls, setSnapControls] = useState(true);
  const [values, setValues] = useState<Vec3>([0, 0, 0]), [options, setOptions] = useState<SurfaceOptions>({ ...DEFAULT_SURFACE_OPTIONS });
  const [busy, setBusy] = useState(true), [message, setMessage] = useState('Reading surface controls…'), [error, setError] = useState('');
  const [hasSource, setHasSource] = useState(false);
  const [wire, setWire] = useState(false), [before, setBefore] = useState(false), [changed, setChanged] = useState(false), [closing, setClosing] = useState(false);
  const [position, setPosition] = useState({ index: -1, count: 0 }), [radius, setRadius] = useState(1), [knownLength, setKnownLength] = useState(100), [unit, setUnit] = useState('mm');
  const original = useRef<Blob | undefined>(undefined), latestBlob = useRef<Blob | undefined>(undefined), latest = useRef<SurfaceDocument | null>(null);
  const history = useRef<SurfaceDocument[]>([]), cursor = useRef(-1), alive = useRef(true), pending = useRef<AbortController | undefined>(undefined);
  const controls = useRef<HTMLButtonElement>(null);
  const session = useRef(crypto.randomUUID());
  const setCurrent = (value: SurfaceDocument, blob: Blob) => {
    latest.current = value; latestBlob.current = blob; setDocument(value); setSelected([]);
    const feature = value.features.find(item => !item.edited && item.radius !== undefined);
    if (feature?.radius !== undefined) setRadius(feature.radius * value.calibration.scale);
    setPosition({ index: cursor.current, count: history.current.length });
  };
  const record = (value: SurfaceDocument) => {
    history.current.splice(cursor.current + 1); history.current.push(value); cursor.current++;
    let bytes = history.current.reduce((n, entry) => n + JSON.stringify(entry).length * 2, 0);
    while (history.current.length > 2 && (history.current.length > 33 || bytes > 128 * 1024 * 1024)) {
      bytes -= JSON.stringify(history.current[1]).length * 2; history.current.splice(1, 1); cursor.current--;
    }
  };
  useEffect(() => {
    alive.current = true; const request = new AbortController(); pending.current = request;
    controls.current?.focus();
    (async () => {
      try {
        const response = await fetch(modelUrl, { signal: request.signal });
        if (!response.ok) throw new Error('The selected model could not be read');
        const blob = await response.blob(), current = await inspectSurface(blob, request.signal, session.current);
        let source: Blob | undefined = blob;
        if (originalUrl) {
          const originalResponse = await fetch(originalUrl, { signal: request.signal });
          if (originalResponse.ok) source = await originalResponse.blob();
          else { source = undefined; setError('Original geometry is unavailable. Controls remain editable; reopen its saved mesh version to rebuild.'); }
        }
        if (!alive.current || request.signal.aborted) return;
        original.current = source; latestBlob.current = blob;
        setHasSource(!!source);
        if (current) { record(current); setCurrent(current, blob); setOptions(current.settings || { ...DEFAULT_SURFACE_OPTIONS }); }
        setMessage(current ? 'Select a surface to expose its controls. Shift adds to the selection.' : 'Rebuild this model to create editable surfaces and controls.');
      } catch (reason) { if (alive.current && !request.signal.aborted) setError(String(reason)); }
      finally { if (alive.current) setBusy(false); }
    })();
    return () => { alive.current = false; pending.current?.abort(); };
  }, [modelUrl, originalUrl]);

  const submit = async (operation: SurfaceOperation, target?: number) => {
    const current = latest.current;
    if (busy || !current) return;
    const request = new AbortController(); pending.current = request; setBusy(true); setError(''); setBefore(false);
    try {
      const body = new FormData(); body.append('document', JSON.stringify(current)); body.append('operation', JSON.stringify(operation)); body.append('base_revision', String(current.revision));
      body.append('session', session.current);
      const blob = await (await surfaceRequest('revise', body, request.signal)).blob();
      const next = await inspectSurface(blob, request.signal, session.current);
      if (!next) throw new Error('The edited model lost its surface controls');
      if (!alive.current || request.signal.aborted) return;
      if (target === undefined) record(next); else cursor.current = target;
      setCurrent(next, blob); setChanged(true); setMessage('Surface updated. Keep this version when finished.');
    } catch (reason) { if (alive.current && !request.signal.aborted) setError(String(reason)); }
    finally { if (alive.current) setBusy(false); }
  };
  const undo = (direction: -1 | 1) => {
    const target = cursor.current + direction;
    if (target >= 0 && target < history.current.length) void submit({ kind: 'restore', state: history.current[target] }, target);
  };
  const rebuild = async () => {
    if (busy || !original.current) return;
    const request = new AbortController(); pending.current = request; setBusy(true); setError(''); setBefore(false);
    try {
      const result = await rebuildSurface(original.current, options, request.signal, value => { if (alive.current) setMessage(value); });
      const next = await inspectSurface(result.blob, request.signal, session.current);
      if (!next) throw new Error('The reconstruction has no editable controls');
      if (!alive.current || request.signal.aborted) return;
      history.current = []; cursor.current = -1; record(next); setCurrent(next, result.blob); setChanged(true);
      setMessage(`${result.report.patch_count} rebuilt surfaces. Select one to edit its controls.`);
    } catch (reason) { if (alive.current) setError(request.signal.aborted ? 'Reconstruction cancelled. The original is retained.' : String(reason)); }
    finally { if (alive.current) setBusy(false); }
  };
  const select = (ids: number[], add: boolean) => { if (!busy && !before) setSelected(previous => add ? [...new Set([...previous, ...ids])] : ids); };
  const feature = document?.features.find(item => !item.edited && (!selected.length || item.point_ids.some(id => selected.includes(id))));
  const measure = useMemo(() => document ? selectionMeasure(document, selected) : undefined, [document, selected]);
  const pointUnit = document?.calibration.unit || 'model';
  const pointScale = document?.calibration.scale || 1;
  const transform = (operation: SurfaceOperation) => {
    const normalized = { ...operation, symmetry: symmetry === 'none' ? undefined : symmetry };
    void submit(normalized);
  };
  const numericTransform = () => {
    const vector = values.map((value, index) => tool === 'move'
      ? (axis === 'free' || axis.includes('xyz'[index]) ? value / pointScale : 0) : value) as Vec3;
    transform({ kind: tool, ids: selected, value: vector });
  };
  const canUndo = !busy && !closing && position.index > 0;
  const canRedo = !busy && !closing && position.index < position.count - 1;
  useViewportEdits({
    undo: canUndo ? () => undo(-1) : undefined,
    redo: canRedo ? () => undo(1) : undefined,
  });
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement || event.target instanceof HTMLTextAreaElement) return;
      if (event.key === 'Escape' && !busy) { event.preventDefault(); if (changed) setClosing(true); else onClose(); }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const keep = () => { if (!busy && latestBlob.current) onKeep(latestBlob.current, true); };
  const meshCopy = async () => {
    if (!latestBlob.current || busy) return;
    const request = new AbortController(); pending.current = request; setBusy(true);
    try {
      const body = new FormData(); body.append('mesh', latestBlob.current, 'surface.glb');
      const blob = await (await surfaceRequest('bake', body, request.signal)).blob();
      if (alive.current) onKeep(blob, false);
    } catch (reason) { if (alive.current && !request.signal.aborted) setError(String(reason)); }
    finally { if (alive.current) setBusy(false); }
  };
  return <section className="surface-editor" role="dialog" aria-modal="true" aria-label="Surface editor" onKeyDown={event => {
    if (event.key !== 'Tab') return;
    const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),summary')].filter(element => element.getClientRects().length);
    const active = event.currentTarget.ownerDocument.activeElement;
    if (event.shiftKey && active === focusable[0]) { event.preventDefault(); focusable.at(-1)?.focus(); }
    else if (!event.shiftKey && active === focusable.at(-1)) { event.preventDefault(); focusable[0]?.focus(); }
  }}>
    <header><div><strong>Surface</strong><span>Shaded controls · precision editing</span></div><div className="surface-actions">
      <button aria-label="Undo surface edit" disabled={!canUndo} onClick={() => undo(-1)}>Undo</button>
      <button aria-label="Redo surface edit" disabled={!canRedo} onClick={() => undo(1)}>Redo</button>
      <button disabled={busy || !document || !changed} onClick={keep}>Keep version</button>
      <button ref={controls} onClick={() => { if (busy) pending.current?.abort(); else if (changed) setClosing(true); else onClose(); }}>{busy ? 'Cancel' : 'Close'}</button>
    </div></header>
    {closing && <div className="surface-discard" role="status">Keep this edited version before closing?<button onClick={keep}>Keep version</button><button onClick={onClose}>Discard preview</button><button onClick={() => setClosing(false)}>Continue editing</button></div>}
    <div className="surface-body"><div className="surface-canvas">
      <SurfaceView key={document?.id || 'source'} frameDocument={document} document={before ? null : document} sourceUrl={before ? originalUrl || modelUrl : modelUrl} selected={selected} selectionKind={selectionKind} tool={tool} axis={axis}
        snap={snap / pointScale} snapControls={snapControls} wire={wire} busy={busy || before} onSelect={select} onOperation={transform} />
      {busy && <div className="surface-progress" role="status">{message}</div>}
    </div><aside aria-label="Surface precision tools">
      <fieldset disabled={busy}><legend>Reconstruction</legend>
        <label>Finish strength · {Math.round(options.strength * 100)}%<input type="range" aria-label="Surface finish strength" min="0" max="1" step=".05" value={options.strength} onChange={event => setOptions({ ...options, strength: +event.target.value })} /></label>
        <label>Detail preservation · {Math.round(options.detail * 100)}%<input type="range" aria-label="Surface detail preservation" min="0" max="1" step=".05" value={options.detail} onChange={event => setOptions({ ...options, detail: +event.target.value })} /></label>
        <button disabled={!hasSource} onClick={() => void rebuild()}>Rebuild surface</button>
      </fieldset>
      {document && <>
        <fieldset disabled={busy || before}><legend>Select and shape</legend>
          <div className="surface-segment">{(['points', 'curves', 'surfaces'] as const).map(mode => <button key={mode} aria-pressed={mode === selectionKind} onClick={() => setSelectionKind(mode)}>{mode}</button>)}</div>
          <small>{selected.length} controls selected · Shift adds</small>
          <div className="surface-segment">{(['move', 'rotate', 'scale'] as const).map(mode => <button key={mode} aria-pressed={mode === tool} onClick={() => { setTool(mode); setValues(mode === 'scale' ? [1, 1, 1] : [0, 0, 0]); }}>{mode}</button>)}</div>
          <label>Axis / working plane<select aria-label="Surface working axes" value={axis} onChange={event => setAxis(event.target.value)}>{['free', 'x', 'y', 'z', 'xy', 'xz', 'yz'].map(value => <option key={value}>{value}</option>)}</select></label>
          <label>Grid snap ({pointUnit})<input type="number" aria-label="Surface snap increment" min="0" step=".1" value={snap} onChange={event => setSnap(Math.max(0, Number(event.target.value) || 0))} /></label>
          <label className="surface-check"><input type="checkbox" checked={snapControls} onChange={event => setSnapControls(event.target.checked)} />Snap to controls and feature centers</label>
          <div className="surface-vector">{['X', 'Y', 'Z'].map((label, index) => <label key={label}>{label}<input aria-label={`Surface ${tool} ${label}`} type="number" step=".1" value={Number.isFinite(values[index]) ? values[index] : ''} onChange={event => setValues(previous => previous.map((value, i) => i === index ? event.target.valueAsNumber : value) as Vec3)} /></label>)}</div>
          <small>{tool === 'rotate' ? 'Degrees' : tool === 'scale' ? 'Scale factors' : pointUnit}</small>
          <button disabled={!selected.length || values.some(value => !Number.isFinite(value))} onClick={numericTransform}>Apply {tool}</button>
          <label>Mirror edits<select aria-label="Surface symmetry" value={symmetry} onChange={event => setSymmetry(event.target.value)}><option value="none">Off</option>{['x', 'y', 'z'].map(value => <option key={value} value={value}>{value.toUpperCase()} = 0</option>)}</select></label>
          <div className="surface-actions"><button disabled={!selected.length} onClick={() => void submit({ kind: 'pin', ids: selected, enabled: true })}>Pin</button><button disabled={!selected.length} onClick={() => void submit({ kind: 'pin', ids: selected, enabled: false })}>Unpin</button></div>
          <button onClick={() => void submit({ kind: 'refine' })}>Add control rows</button>
          <button disabled={selected.length < 3 || selected.length > 256} onClick={() => void submit({ kind: 'planarize', ids: selected, normal: axis === 'xy' ? [0, 0, 1] : axis === 'yz' ? [1, 0, 0] : [0, 1, 0] })}>Make planar in working plane</button>
        </fieldset>
        {feature && <fieldset disabled={busy || before}><legend>Recognized {feature.kind}</legend>
          {feature.radius !== undefined && <><label>Radius ({pointUnit})<input type="number" aria-label="Surface feature radius" min=".000001" step=".1" value={radius} onChange={event => setRadius(event.target.valueAsNumber)} /></label><button disabled={!Number.isFinite(radius) || radius <= 0} onClick={() => void submit({ kind: 'radius', feature: feature.id, radius: radius / pointScale })}>Set radius</button></>}
          <button onClick={() => void submit({ kind: 'convert', feature: feature.id })}>Convert to freeform controls</button>
        </fieldset>}
        <fieldset disabled={busy}><legend>Measure and scale</legend>
          {measure ? <output>{measure.label}: {measure.value.toFixed(4)} {measure.unit}</output> : <small>Select two controls for distance, three for angle.</small>}
          <label>Known distance<input aria-label="Known surface distance" type="number" min=".000001" value={knownLength} onChange={event => setKnownLength(event.target.valueAsNumber)} /></label>
          <label>Units<select aria-label="Surface measurement units" value={unit} onChange={event => setUnit(event.target.value)}>{['mm', 'cm', 'm', 'in'].map(value => <option key={value}>{value}</option>)}</select></label>
          <button disabled={selected.length !== 2 || !measure || measure.value <= 0 || !Number.isFinite(knownLength) || knownLength <= 0} onClick={() => void submit({ kind: 'calibrate', unit, scale: knownLength / ((measure?.value || 1) / pointScale) })}>Set measured scale</button>
        </fieldset>
      </>}
      <fieldset><legend>View</legend><label className="surface-check"><input type="checkbox" checked={before} disabled={!hasSource} onChange={event => setBefore(event.target.checked)} />Show original</label><label className="surface-check"><input type="checkbox" checked={wire} onChange={event => setWire(event.target.checked)} />Triangle wireframe</label>
        {document && <button disabled={busy} onClick={() => void meshCopy()}>Create sculptable mesh copy</button>}
      </fieldset>
      <p role="status">{message}</p>{document?.appearance_stale && <p>Geometry changed. Rebuild materials after keeping this version.</p>}
      {error && <p className="surface-error" role="alert">{error}</p>}
    </aside></div>
  </section>;
}
