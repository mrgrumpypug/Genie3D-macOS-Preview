import { useEffect, useRef, useState } from 'react';
import type { ReviewImage } from './batchReviewModel';
import { detectSheet } from './batchSheets';
import type { RegionBounds, SheetSource } from './batchSheets';

interface Props { image: ReviewImage; siblings: ReviewImage[]; modelBusy?: boolean; onApply: (sheet: SheetSource, regions: { bounds: RegionBounds; included: boolean }[] | null, reset?: boolean) => void; onClose: () => void }
export function BatchSheetEditor({ image, siblings, modelBusy = false, onApply, onClose }: Props) {
  const source = image.sheet?.file ?? image.file;
  const [url, setUrl] = useState('');
  const [size, setSize] = useState({ width: image.sheet?.width ?? 0, height: image.sheet?.height ?? 0 });
  const [regions, setRegions] = useState(() => siblings.filter(item => item.bounds).map(item => ({ bounds: item.bounds!, included: item.included })));
  const [selected, setSelected] = useState(0);
  const [drawing, setDrawing] = useState<'add' | 'replace' | null>(null);
  const [pending, setPending] = useState<RegionBounds | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmRedetect, setConfirmRedetect] = useState(false);
  const [resetSelections, setResetSelections] = useState(false);
  const drag = useRef<[number, number] | null>(null);
  const controller = useRef<AbortController | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement;
    const value = URL.createObjectURL(source); setUrl(value); panel.current?.focus();
    return () => { URL.revokeObjectURL(value); controller.current?.abort(); previous?.focus(); };
  }, [source]);
  const sheet = (): SheetSource => ({ id: image.sheet?.id ?? image.id, file: source, ...size,
    version: image.sheet?.version ?? 'sheet-regions-v1', warnings: [], normalize: image.sheet?.normalize ?? true });
  const redetect = async () => {
    setConfirmRedetect(false); setBusy(true); setError('');
    const request = new AbortController(); controller.current = request;
    try {
      const result = await detectSheet(source, request.signal);
      if (request.signal.aborted) return;
      setSize({ width: result.width, height: result.height });
      setRegions(result.regions.map(bounds => ({ bounds, included: true }))); setSelected(0);
      setResetSelections(true);
      setError(result.warnings.join(' '));
    } catch (reason) { if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (!request.signal.aborted) setBusy(false); }
  };
  const point = (event: React.PointerEvent<SVGSVGElement>): [number, number] => {
    const rect = event.currentTarget.getBoundingClientRect();
    return [Math.round(Math.max(0, Math.min(size.width, (event.clientX-rect.left)*size.width/rect.width))),
      Math.round(Math.max(0, Math.min(size.height, (event.clientY-rect.top)*size.height/rect.height)))];
  };
  const valid = regions.length > 0 && regions.every(({ bounds: [x0,y0,x1,y1] }) =>
    [x0,y0,x1,y1].every(Number.isInteger) && x0 >= 0 && y0 >= 0 && x1 <= size.width && y1 <= size.height && x1 > x0 && y1 > y0);
  return <div className="br-sheet-backdrop" onKeyDown={event => {
    event.stopPropagation();
    if (event.key === 'Escape') { if (drawing) { setDrawing(null); setPending(null); drag.current = null; } else onClose(); }
    if (event.key === 'Tab') {
      const controls = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? []);
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  }}>
    <div ref={panel} className="br-sheet-editor" role="dialog" aria-modal="true" aria-label="Sheet regions" tabIndex={-1}>
      <header><strong>Sheet regions · {source.name}</strong><button className="btn btn-ghost" onClick={onClose}>Cancel</button></header>
      <div className="br-sheet-actions">
        <button className="btn btn-ghost" disabled={busy || regions.length >= 100} aria-pressed={drawing === 'add'} onClick={() => setDrawing('add')}>Add subject</button>
        <button className="btn btn-ghost" disabled={busy || !regions[selected]} aria-pressed={drawing === 'replace'} onClick={() => setDrawing('replace')}>Redraw selected region</button>
        <button className="btn btn-ghost" disabled={busy || modelBusy} title={modelBusy ? 'Finish current subject preparation before detecting again.' : undefined} onClick={() => setConfirmRedetect(true)}>Detect again</button>
        <button className="btn btn-ghost" disabled={busy || !size.width} onClick={() => onApply(sheet(), null)}>Keep as one image</button>
      </div>
      {confirmRedetect && <p role="alert">Replace these regions with a new detection? <button className="btn btn-ghost" disabled={modelBusy} onClick={() => void redetect()}>Replace regions</button><button className="btn btn-ghost" onClick={() => setConfirmRedetect(false)}>Keep edits</button></p>}
      <p role="status">{busy ? 'Detecting subjects…' : drawing ? 'Drag a rectangle around the complete subject.' : 'Select a numbered region to adjust its bounds or inclusion.'}</p>
      {error && <p role="alert" className="br-error">{error}</p>}
      <div className="br-sheet-art" style={{ aspectRatio: size.width && size.height ? `${size.width}/${size.height}` : '4/3' }}>
        <img src={url} alt="Original character sheet" draggable={false} onLoad={event => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} />
        <svg viewBox={`0 0 ${size.width || 1} ${size.height || 1}`} aria-label="Subject regions" style={{ touchAction: 'none', cursor: drawing ? 'crosshair' : 'default' }}
          onPointerDown={event => { if (!drawing || busy || event.button !== 0) return; drag.current = point(event); event.currentTarget.setPointerCapture(event.pointerId); }}
          onPointerMove={event => { if (!drag.current) return; const [x,y] = point(event), [sx,sy] = drag.current; setPending([Math.min(x,sx),Math.min(y,sy),Math.max(x,sx),Math.max(y,sy)]); }}
          onPointerCancel={() => { drag.current = null; setPending(null); }}
          onPointerUp={event => {
            if (!drag.current) return;
            const [x,y] = point(event), [sx,sy] = drag.current;
            const bounds: RegionBounds = [Math.min(x,sx),Math.min(y,sy),Math.max(x,sx),Math.max(y,sy)];
            drag.current = null; setPending(null); event.currentTarget.releasePointerCapture(event.pointerId);
            if (bounds[2]-bounds[0] < 4 || bounds[3]-bounds[1] < 4) return;
            if (drawing === 'add') { setSelected(regions.length); setRegions(items => [...items, { bounds, included: true }]); }
            else setRegions(items => items.map((item,index) => index === selected ? { ...item, bounds } : item));
            setDrawing(null);
          }}>
          {regions.map(({ bounds: [x0,y0,x1,y1], included }, index) => <g key={index} onClick={() => { if (!drawing) setSelected(index); }} opacity={included ? 1 : .35}>
            <rect x={x0} y={y0} width={Math.max(0,x1-x0)} height={Math.max(0,y1-y0)} fill="transparent" stroke={selected === index ? '#70e6ba' : '#fff'} strokeWidth={selected === index ? 4 : 2} />
            <text x={x0+5} y={y0+23} fill="#fff" stroke="#111" strokeWidth=".7" fontSize="22">{index+1}</text>
          </g>)}
          {pending && <rect x={pending[0]} y={pending[1]} width={pending[2]-pending[0]} height={pending[3]-pending[1]} fill="#70e6ba22" stroke="#70e6ba" strokeWidth="3" />}
        </svg>
      </div>
      <div className="br-sheet-region-list" aria-label="Select subject">{regions.map((_, index) => <button key={index} className="btn btn-ghost" aria-pressed={index === selected} onClick={() => setSelected(index)}>Subject {index+1}</button>)}</div>
      {regions[selected] && <div className="br-sheet-actions">
        {['Left','Top','Right','Bottom'].map((label, axis) => <label key={label}>{label}<input type="number" aria-label={`Region ${label.toLowerCase()}`} value={regions[selected].bounds[axis]} min={0} max={axis % 2 ? size.height : size.width} onChange={event => {
          const value = Number(event.target.value); setRegions(items => items.map((item,index) => index === selected ? { ...item, bounds: item.bounds.map((n,i) => i === axis ? value : n) as RegionBounds } : item));
        }} /></label>)}
        <label><input type="checkbox" checked={regions[selected].included} onChange={event => setRegions(items => items.map((item,index) => index === selected ? { ...item, included: event.target.checked } : item))} />Include subject {selected+1}</label>
        <button className="btn btn-ghost" onClick={() => { setRegions(items => items.filter((_,index) => index !== selected)); setSelected(0); }}>Remove region</button>
      </div>}
      <footer><button className="btn btn-primary" disabled={busy || !valid || !!drawing} onClick={() => onApply(sheet(), regions, resetSelections)}>Apply {regions.length} regions</button></footer>
    </div>
  </div>;
}
