import { useCallback, useEffect, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { BatchReviewPreview } from '../batch/BatchReviewPreview';
import { copyImageToClipboard } from '../../components/imageClipboard';
import type { DocumentRef } from './core';
import { documentImageFile, type ResolvedDocument } from './registry';
import { useDocumentDock } from './store';

export function ImageDocument({ document: item, asset }: { document: DocumentRef; asset: ResolvedDocument }) {
  const [owned, setOwned] = useState('');
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [copying, setCopying] = useState(false);
  const [notice, setNotice] = useState('');
  const [dragging, setDragging] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const dragThumbnail = useRef<HTMLCanvasElement>(null);
  const pointerDrag = useRef<{ id: number; x: number; y: number; dragging: boolean; over: boolean } | null>(null);
  useEffect(() => {
    const finish = () => {
      pointerDrag.current = null;
      if (dragThumbnail.current) dragThumbnail.current.style.visibility = 'hidden';
      setDragging(false);
      window.dispatchEvent(new CustomEvent('genie:document-pointer-hover', { detail: false }));
    };
    window.addEventListener('dragend', finish);
    window.addEventListener('drop', finish);
    window.addEventListener('blur', finish);
    return () => {
      window.removeEventListener('dragend', finish);
      window.removeEventListener('drop', finish);
      window.removeEventListener('blur', finish);
      if (pointerDrag.current?.dragging) window.dispatchEvent(new CustomEvent('genie:document-pointer-hover', { detail: false }));
    };
  }, []);
  useEffect(() => {
    if (!asset.blob) return;
    const url = URL.createObjectURL(asset.blob); setOwned(url);
    return () => URL.revokeObjectURL(url);
  }, [asset.blob]);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const outside = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(null); };
    const dismiss = () => setMenu(null);
    window.addEventListener('pointerdown', outside);
    window.addEventListener('resize', dismiss);
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('resize', dismiss); };
  }, [menu]);
  const updateView = useCallback((view: Record<string, unknown>) => useDocumentDock.getState().updateView(item.id, view), [item.id]);
  const copy = async () => {
    if (copying) return;
    setCopying(true); setNotice(''); setMenu(null);
    try { await copyImageToClipboard(() => documentImageFile(item.id)); setNotice('Image copied to clipboard.'); }
    catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { setCopying(false); }
  };
  const drawThumbnail = (image: HTMLImageElement) => {
    const canvas = dragThumbnail.current;
    const context = canvas?.getContext('2d');
    if (canvas && context && image.naturalWidth && image.naturalHeight) {
      const scale = Math.min(62 / image.naturalWidth, 62 / image.naturalHeight);
      const width = Math.max(1, Math.round(image.naturalWidth * scale));
      const height = Math.max(1, Math.round(image.naturalHeight * scale));
      canvas.width = width + 2; canvas.height = height + 2;
      context.save();
      context.beginPath(); context.roundRect(.5, .5, canvas.width - 1, canvas.height - 1, Math.min(10, canvas.height / 2, canvas.width / 2)); context.clip();
      const style = getComputedStyle(preview.current!);
      context.fillStyle = style.getPropertyValue('--bg-panel').trim() || '#171923';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 1, 1, width, height);
      context.restore();
      context.strokeStyle = style.getPropertyValue('--border').trim() || '#ffffff30';
      context.lineWidth = 1;
      context.stroke();
    }
    return canvas;
  };
  const startDrag = (event: DragEvent<HTMLImageElement>) => { event.preventDefault(); };
  const pointerDown = (event: ReactPointerEvent<HTMLImageElement>) => {
    event.preventDefault(); setMenu(null);
    pointerDrag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false, over: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const pointerMove = (event: ReactPointerEvent<HTMLImageElement>) => {
    const drag = pointerDrag.current;
    if (!drag || drag.id !== event.pointerId) return;
    if (!drag.dragging && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= 5) {
      drag.dragging = true; drawThumbnail(event.currentTarget); setDragging(true);
    }
    if (!drag.dragging) return;
    const canvas = dragThumbnail.current;
    if (canvas) { canvas.style.left = `${event.clientX - canvas.width / 2}px`; canvas.style.top = `${event.clientY - canvas.height / 2}px`; canvas.style.visibility = 'visible'; }
    const over = Boolean(document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-genie-document-drop-target]'));
    if (over !== drag.over) { drag.over = over; window.dispatchEvent(new CustomEvent('genie:document-pointer-hover', { detail: over })); }
  };
  const finishPointer = (event: ReactPointerEvent<HTMLImageElement>, cancelled = false) => {
    const drag = pointerDrag.current;
    if (!drag || drag.id !== event.pointerId) return;
    pointerDrag.current = null;
    if (dragThumbnail.current) dragThumbnail.current.style.visibility = 'hidden';
    setDragging(false);
    window.dispatchEvent(new CustomEvent('genie:document-pointer-hover', { detail: false }));
    if (!cancelled && drag.dragging && document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-genie-document-drop-target]')) {
      window.dispatchEvent(new CustomEvent('genie:document-pointer-drop', { detail: item.id }));
    }
  };
  const openMenu = (x: number, y: number) => setMenu({ x: Math.max(8, Math.min(x, window.innerWidth - 248)), y: Math.max(8, Math.min(y, window.innerHeight - 104)) });
  return <div ref={preview} className="document-image" data-dragging={dragging || undefined} onContextMenu={event => {
    if ((event.target as HTMLElement).closest('.br-zoom')) return;
    event.preventDefault(); event.stopPropagation(); openMenu(event.clientX, event.clientY);
  }} onKeyDown={event => {
    if ((event.target as HTMLElement).closest('.br-zoom')) return;
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault(); event.stopPropagation();
      const bounds = event.currentTarget.getBoundingClientRect(); openMenu(bounds.left + 16, bounds.top + 16);
    } else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'c') {
      event.preventDefault(); event.stopPropagation(); void copy();
    }
  }}>
    <canvas ref={dragThumbnail} className="document-drag-thumbnail" width={64} height={64} aria-hidden="true" />
    <BatchReviewPreview url={asset.blob ? owned : asset.url} label={item.label} viewContext={item.view} onViewContext={updateView} onImageDragStart={startDrag} onImagePointerDown={pointerDown} onImagePointerMove={pointerMove} onImagePointerUp={finishPointer} onImagePointerCancel={event => finishPointer(event, true)} />
    {(notice || copying) && <p className="document-image-notice" role="status">{copying ? 'Copying image…' : notice}</p>}
    {menu && createPortal(<div ref={menuRef} className="project-options document-image-menu" role="menu" aria-label="Image actions" style={{ position: 'fixed', left: menu.x, top: menu.y, right: 'auto', width: 232, maxWidth: 'calc(100vw - 16px)', zIndex: 12000 }} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }} onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); setMenu(null); preview.current?.querySelector<HTMLElement>('.br-preview')?.focus(); }
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'ArrowDown' ? (index + 1) % buttons.length : event.key === 'ArrowUp' ? (index - 1 + buttons.length) % buttons.length : -1;
      if (next >= 0) { event.preventDefault(); buttons[next]?.focus(); }
    }}>
      <button type="button" role="menuitem" disabled={copying} onClick={() => void copy()}>Copy image to clipboard</button>
      <button type="button" role="menuitem" disabled={!document.querySelector('[data-genie-omnibox]')} onClick={() => {
        setMenu(null);
        void documentImageFile(item.id).then(file => window.dispatchEvent(new CustomEvent('genie:load-media', { detail: { files: [file] } })))
          .catch(error => setNotice(error instanceof Error ? error.message : String(error)));
      }}>Stage in Omnibox</button>
    </div>, document.body)}
  </div>;
}
