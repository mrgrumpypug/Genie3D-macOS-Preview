import { useEffect, useRef, useState } from 'react';
import { createReviewPreview } from '../../components/multiImageSubjectSelection';
import { ViewportZoomControl } from '../../components/ViewportZoomControl';
import type { ViewportZoomSelection } from '../../components/ViewportZoomControl';

// Thumbnails never decode an entire dataset together. At most two transient
// source bitmaps exist here; createReviewPreview closes each before returning.
const pending: (() => Promise<void>)[] = [];
let active = 0;
function drain() {
  while (active < 2 && pending.length) {
    active++;
    void pending.shift()!().finally(() => { active--; drain(); });
  }
}
export function BatchReviewThumbnail({ file, label }: { file: File; label: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let disposed = false, started = false, ownedUrl = '';
    setUrl(''); setFailed(false);
    const start = () => {
      if (started || disposed) return;
      started = true;
      pending.push(async () => {
        if (disposed) return;
        try {
          const { url: value } = await createReviewPreview(file, true, 240);
          if (disposed) URL.revokeObjectURL(value);
          else { ownedUrl = value; setUrl(value); }
        } catch { if (!disposed) setFailed(true); }
      });
      drain();
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { start(); observer?.disconnect(); }
    }, { rootMargin: '80px' });
    if (observer && ref.current) observer.observe(ref.current); else start();
    return () => { disposed = true; observer?.disconnect(); if (ownedUrl) URL.revokeObjectURL(ownedUrl); };
  }, [file]);
  return <span ref={ref} className="br-thumb-art">{url ? <img src={url} alt={label} /> : <span aria-label={failed ? 'Preview unavailable' : 'Preparing preview'}>{failed ? '◇' : '…'}</span>}</span>;
}

export function BatchReviewPreview({ file, url, label, waiting = false, reselecting = false, onReselect, viewContext, onViewContext, onImageDragStart, onImagePointerDown, onImagePointerMove, onImagePointerUp, onImagePointerCancel }: { onImageDragStart?: React.DragEventHandler<HTMLImageElement>; onImagePointerDown?: React.PointerEventHandler<HTMLImageElement>; onImagePointerMove?: React.PointerEventHandler<HTMLImageElement>; onImagePointerUp?: React.PointerEventHandler<HTMLImageElement>; onImagePointerCancel?: React.PointerEventHandler<HTMLImageElement>; viewContext?: Record<string, unknown>; onViewContext?: (view: Record<string, unknown>) => void; file?: File; url?: string; label: string; waiting?: boolean; subject?: boolean; reselecting?: boolean; onReselect?: (polygon: Array<[number, number]>, box: [number, number, number, number]) => void }) {
  const initialView = useRef(viewContext);
  const [owned, setOwned] = useState('');
  const [manualZoom, setManualZoom] = useState(() => typeof viewContext?.zoom === 'number' ? viewContext.zoom : 1);
  const [isAdaptiveFit, setIsAdaptiveFit] = useState(viewContext?.fit !== false);
  const [showZoomMenu, setShowZoomMenu] = useState(false);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [imageSize, setImageSize] = useState({ source: '', width: 0, height: 0 });
  const viewport = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const points = useRef<Array<[number, number]>>([]);
  const [outline, setOutline] = useState('');
  const zoomControl = useRef<HTMLDivElement>(null);
  const [pan, setPan] = useState(() => ({ x: typeof viewContext?.x === 'number' ? viewContext.x : 0, y: typeof viewContext?.y === 'number' ? viewContext.y : 0 }));
  const [failed, setFailed] = useState(false);
  const drag = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);
  useEffect(() => {
    const view = initialView.current;
    setManualZoom(typeof view?.zoom === 'number' ? view.zoom : 1);
    setIsAdaptiveFit(view?.fit !== false); setShowZoomMenu(false);
    setPan({ x: typeof view?.x === 'number' ? view.x : 0, y: typeof view?.y === 'number' ? view.y : 0 }); setFailed(false);
    if (!file) { setOwned(''); return; }
    const value = URL.createObjectURL(file); setOwned(value);
    return () => URL.revokeObjectURL(value);
  }, [file, url]);
  useEffect(() => {
    onViewContext?.({ zoom: manualZoom, fit: isAdaptiveFit, x: pan.x, y: pan.y });
  }, [manualZoom, isAdaptiveFit, pan.x, pan.y, onViewContext]);
  const source = file ? owned : url;
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const measure = () => { const rect = node.getBoundingClientRect(); setContainerSize({ width: rect.width, height: rect.height }); };
    measure();
    const observer = new ResizeObserver(measure); observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!showZoomMenu) return;
    const outside = (event: MouseEvent) => { if (!zoomControl.current?.contains(event.target as Node)) setShowZoomMenu(false); };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [showZoomMenu]);
  const size = imageSize.source === source ? imageSize : { width: 0, height: 0 };
  // Match the editor's 48px fit margins and true image-pixel percentage.
  const fitWidth = size.width ? (containerSize.width > 48 ? containerSize.width - 48 : containerSize.width) / size.width : 1;
  const fitHeight = size.height ? (containerSize.height > 48 ? containerSize.height - 48 : containerSize.height) / size.height : 1;
  const fit = Math.min(fitWidth, fitHeight) || 1;
  const zoom = isAdaptiveFit ? Math.round(fit * 100) / 100 : manualZoom;
  const selectZoom = (selection: ViewportZoomSelection) => {
    setIsAdaptiveFit(selection === 'fit');
    setManualZoom(typeof selection === 'number' ? selection : selection === 'width' ? fitWidth : selection === 'height' ? fitHeight : selection === 'fit' ? fit : 1);
    setPan({ x: 0, y: 0 }); setShowZoomMenu(false);
  };
  const point = (event: React.PointerEvent<HTMLDivElement>): [number, number] => {
    const rect = image.current!.getBoundingClientRect();
    return [Math.max(0, Math.min(size.width, (event.clientX - rect.left) * size.width / rect.width)), Math.max(0, Math.min(size.height, (event.clientY - rect.top) * size.height / rect.height))];
  };
  return <div className="br-preview-shell">
    <div ref={viewport} className="br-preview" tabIndex={0} aria-label="Image viewport" onKeyDown={event => {
      if (event.key === 'Escape' && showZoomMenu) { event.stopPropagation(); setShowZoomMenu(false); }
      if ((event.target as HTMLElement).closest('button')) return;
      if (event.key === '+' || event.key === '=') { event.preventDefault(); setIsAdaptiveFit(false); setManualZoom(Math.min(8, Math.round(zoom * 1.2 * 100) / 100)); }
      else if (event.key === '-' || event.key === '_') { event.preventDefault(); setIsAdaptiveFit(false); setManualZoom(Math.max(.1, Math.round(zoom / 1.2 * 100) / 100)); }
      else if ((event.ctrlKey || event.metaKey) && (event.key === '0' || event.key === '1')) { event.preventDefault(); selectZoom(event.key === '0' ? 'fit' : 'actual'); }
    }} onWheel={event => {
      if (reselecting) return;
      if ((event.target as HTMLElement).closest('.br-zoom')) return;
      event.preventDefault();
      const next = Math.min(8, Math.max(.1, Math.round(zoom * (event.deltaY < 0 ? 1.15 : 1 / 1.15) * 100) / 100));
      const rect = event.currentTarget.getBoundingClientRect(), x = event.clientX - rect.left - rect.width / 2, y = event.clientY - rect.top - rect.height / 2;
      setPan(value => ({ x: Math.round(x - (x - value.x) * next / zoom), y: Math.round(y - (y - value.y) * next / zoom) }));
      setIsAdaptiveFit(false); setManualZoom(next);
    }} onPointerDown={event => {
      if (event.button !== 0 || !source || (event.target as HTMLElement).closest('.br-zoom')) return;
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
      if (reselecting && image.current) { points.current = [point(event)]; setOutline(''); return; }
      drag.current = { x: event.clientX, y: event.clientY, originX: pan.x, originY: pan.y };
    }} onPointerMove={event => {
      if (reselecting && image.current && event.currentTarget.hasPointerCapture(event.pointerId)) {
        points.current.push(point(event)); setOutline(points.current.map(p => p.join(',')).join(' ')); return;
      }
      if (!drag.current) return;
      setIsAdaptiveFit(false); setManualZoom(zoom);
      setPan({ x: drag.current.originX + event.clientX - drag.current.x, y: drag.current.originY + event.clientY - drag.current.y });
    }} onPointerUp={event => {
      drag.current = null;
      if (reselecting && event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
        const polygon = points.current; points.current = []; setOutline('');
        if (polygon.length >= 3) { const xs = polygon.map(p => p[0]), ys = polygon.map(p => p[1]); onReselect?.(polygon, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]); }
      }
    }} onPointerCancel={() => { drag.current = null; points.current = []; setOutline(''); }} style={{ cursor: reselecting ? 'crosshair' : undefined }}>
      {source && !failed ? <img ref={image} draggable={Boolean(onImageDragStart && !onImagePointerDown)} data-allow-drag={onImageDragStart ? 'true' : undefined} tabIndex={onImageDragStart ? 0 : undefined} onDragStart={onImageDragStart} onPointerMove={onImagePointerMove} onPointerUp={onImagePointerUp} onPointerCancel={onImagePointerCancel} onLostPointerCapture={onImagePointerCancel} onPointerDown={event => {
        // Let the browser own native image dragging. Capturing/focusing the
        // surrounding viewport here makes the same gesture become viewport pan.
        if (onImageDragStart && event.pointerType === 'mouse' && event.button === 0) { event.stopPropagation(); onImagePointerDown?.(event); }
      }} title={onImageDragStart ? 'Drag image to Omnibox · drag background to pan · right-click for image actions' : undefined} src={source} alt={label} onLoad={event => setImageSize({ source: source || '', width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} onError={() => setFailed(true)} style={{ pointerEvents: onImageDragStart ? 'auto' : undefined, cursor: onImageDragStart ? 'grab' : undefined, width: size.width || undefined, height: size.height || undefined, maxWidth: 'none', maxHeight: 'none', background: '#85868a', transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }} /> : failed && !waiting ? <div className="br-preview-message">Preview unavailable.</div> : null}
      {reselecting && outline && <svg aria-hidden="true" viewBox={`0 0 ${size.width} ${size.height}`} style={{ position: 'absolute', width: size.width, height: size.height, flexShrink: 0, pointerEvents: 'none', transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}><polyline points={outline} fill="none" stroke="#60A5FA" strokeWidth={Math.max(2, Math.min(size.width, size.height) / 180)} strokeLinecap="round" strokeLinejoin="round" /></svg>}
      {source && !failed && <div ref={zoomControl} className="br-zoom"><ViewportZoomControl zoom={zoom} isAdaptiveFit={isAdaptiveFit} showZoomMenu={showZoomMenu} setShowZoomMenu={setShowZoomMenu} onSelect={selectZoom} menuMaxHeight={Math.max(100, containerSize.height - 55)} /></div>}
    </div>
  </div>;
}
