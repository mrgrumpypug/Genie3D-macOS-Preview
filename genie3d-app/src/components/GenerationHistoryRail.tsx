import { openDocument, projectDocument } from '../features/documents/registry';
import { useDevStore } from '../store/useDevStore';
import { useProjectStore } from '../store/useProjectStore';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ReferenceGenerationVisualizer } from './ReferenceGenerationVisualizer';
import { ThumbnailProgressPill } from './ThumbnailProgressPill';

export interface HistoryPreview {
  id: string;
  previewUrl?: string;
  label: string;
  isLoading?: boolean;
  progress?: number;
  /** Optional 1-based item number for muted bottom-left badge inside the thumbnail. */
  itemNumber?: number;
  /** Optional dead-center status text inside the thumbnail (e.g. "Queued", "Failed"). */
  statusText?: string;
  /** Optional visual tone for status text / badge. */
  statusTone?: 'queued' | 'error' | 'muted';
  /** Optional custom media body (e.g. lazy File-backed preview or prompt tile). */
  renderMedia?: () => ReactNode;
  /** Optional extra class name on the thumbnail button. */
  className?: string;
  /** Optional disabled state. */
  disabled?: boolean;
}

export function ArtifactThumbnail({ artifact, selected, onSelect, itemNumber }: {
  artifact: HistoryPreview; selected: boolean; onSelect: (id: string) => void; itemNumber?: number;
}) {
  const enabled = useDevStore(state => state.experimentalDocumentDock);
  const mesh = useProjectStore(state => state.meshVersions.find(mesh => mesh.id === artifact.id));
  const concept = useProjectStore(state => state.conceptIterations.find(concept => concept.id === artifact.id));
  const previewDocument = !artifact.isLoading && (mesh || concept) ? projectDocument({ id: artifact.id, label: artifact.label, preview: artifact.previewUrl,
    target: mesh ? { kind: 'mesh', id: mesh.id } : { kind: 'concept', id: concept!.id } }) : null;
  const canPreview = enabled && Boolean(previewDocument);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [previewState, setPreviewState] = useState<{ url?: string; loaded: boolean; failed: boolean }>({
    url: artifact.previewUrl,
    loaded: false,
    failed: false,
  });
  const menuRef = useRef<HTMLDivElement>(null);
  const thumbnailRef = useRef<HTMLButtonElement>(null);
  const previewLoaded = previewState.url === artifact.previewUrl && previewState.loaded;
  const previewFailed = previewState.url === artifact.previewUrl && previewState.failed;
  const badgeNumber = artifact.itemNumber ?? itemNumber;

  useLayoutEffect(() => {
    if (!menu || !canPreview || !menuRef.current) return;
    const bounds = menuRef.current.getBoundingClientRect();
    menuRef.current.style.left = `${Math.max(8, Math.min(menu.x, window.innerWidth - bounds.width - 8))}px`;
    menuRef.current.style.top = `${Math.max(8, Math.min(menu.y, window.innerHeight - bounds.height - 8))}px`;
    menuRef.current.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
  }, [menu, canPreview]);
  useEffect(() => {
    if (!canPreview) { setMenu(null); return; }
    if (!menu) return;
    const outside = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(null);
    };
    const dismiss = () => setMenu(null);
    window.addEventListener('pointerdown', outside);
    window.addEventListener('focusin', outside);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('blur', dismiss);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('focusin', outside);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('blur', dismiss);
    };
  }, [menu, canPreview]);

  const classNames = [
    'artifact-thumbnail',
    selected ? 'selected' : '',
    artifact.isLoading ? 'loading' : '',
    artifact.className || '',
  ].filter(Boolean).join(' ');

  const thumbnail = <button type="button" className={classNames}
    ref={thumbnailRef}
    disabled={artifact.disabled}
    data-artifact-id={artifact.id}
    aria-label={artifact.label} aria-pressed={selected} data-tooltip={artifact.label}
    onClick={() => onSelect(artifact.id)}
    onContextMenu={event => {
      if (!canPreview) return;
      event.preventDefault(); event.stopPropagation();
      setMenu({ x: event.clientX, y: event.clientY });
    }}
    onKeyDown={event => {
      if (!canPreview || !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return;
      event.preventDefault(); event.stopPropagation();
      const bounds = event.currentTarget.getBoundingClientRect();
      setMenu({ x: bounds.left, y: bounds.bottom + 4 });
    }}>
    <span className="artifact-thumbnail-media">
      {artifact.isLoading ? (
        <>
          {!previewLoaded && <ReferenceGenerationVisualizer compact />}
          {artifact.previewUrl && !previewFailed && (
            <img
              src={artifact.previewUrl}
              alt=""
              draggable={false}
              style={{ opacity: previewLoaded ? 1 : 0 }}
              onLoad={() => setPreviewState({ url: artifact.previewUrl, loaded: true, failed: false })}
              onError={() => setPreviewState({ url: artifact.previewUrl, loaded: false, failed: true })}
            />
          )}
          <ThumbnailProgressPill progress={artifact.progress} label={`${artifact.label} progress`} />
        </>
      ) : artifact.renderMedia ? (
        <>
          {artifact.renderMedia()}
          {artifact.statusText && (
            <span className={`artifact-status-center has-backdrop${artifact.statusTone ? ` is-${artifact.statusTone}` : ''}`}>
              {artifact.statusText}
            </span>
          )}
        </>
      ) : artifact.previewUrl && !previewFailed ? (
        <>
          <img
            src={artifact.previewUrl}
            alt=""
            draggable={false}
            onLoad={() => setPreviewState({ url: artifact.previewUrl, loaded: true, failed: false })}
            onError={() => setPreviewState({ url: artifact.previewUrl, loaded: false, failed: true })}
          />
          {artifact.statusText && (
            <span className={`artifact-status-center has-backdrop${artifact.statusTone ? ` is-${artifact.statusTone}` : ''}`}>
              {artifact.statusText}
            </span>
          )}
        </>
      ) : artifact.statusText ? (
        <span className={`artifact-status-center${artifact.statusTone ? ` is-${artifact.statusTone}` : ''}`}>
          {artifact.statusText}
        </span>
      ) : (
        <span className="artifact-placeholder" aria-hidden="true">◇</span>
      )}
    </span>
    {typeof badgeNumber === 'number' && (
      <span className={`artifact-index${artifact.statusTone === 'error' ? ' is-error' : ''}`} aria-hidden="true">
        {badgeNumber}
      </span>
    )}
    {selected && <span className="artifact-check" aria-hidden="true">✓</span>}
  </button>;
  return canPreview ? <div className="document-artifact">{thumbnail}{menu && createPortal(
    <div ref={menuRef} className="project-options" role="menu" aria-label={`${artifact.label} actions`}
      style={{ position: 'fixed', left: menu.x, top: menu.y, right: 'auto', width: 200, maxWidth: 'calc(100vw - 16px)', zIndex: 12000 }}
      onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault(); setMenu(null); thumbnailRef.current?.focus({ preventScroll: true });
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault(); menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
        } else if (event.key === 'Tab') {
          // Return to the invoking thumbnail, then let Tab continue normally.
          setMenu(null); thumbnailRef.current?.focus({ preventScroll: true });
        }
      }}>
      <button type="button" role="menuitem" onClick={event => {
        event.stopPropagation(); setMenu(null);
        if (previewDocument) openDocument(previewDocument);
      }}>Send to Preview</button>
    </div>, window.document.body,
  )}</div> : thumbnail;
}

/** Unified glassmorphic filmstrip rail shared across concept, mesh, multi-view, and batch workspaces. */
export function GenerationHistoryRail({
  artifacts, selectedId, onSelect, label, style, className, showNumbers = true,
  hasPrevPage = false, hasNextPage = false, onPrevPage, onNextPage,
}: {
  artifacts: HistoryPreview[]; selectedId: string | null; onSelect: (id: string) => void;
  label: string; style?: CSSProperties; className?: string; showNumbers?: boolean;
  hasPrevPage?: boolean; hasNextPage?: boolean; onPrevPage?: () => void; onNextPage?: () => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [scrollState, setScrollState] = useState({ overflow: false, canLeft: false, canRight: false });

  const checkScroll = useCallback(() => {
    const el = trackRef.current;
    if (!el) return;
    const overflow = el.scrollWidth > el.clientWidth + 2;
    const canLeft = el.scrollLeft > 2;
    const canRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setScrollState(prev =>
      prev.overflow === overflow && prev.canLeft === canLeft && prev.canRight === canRight
        ? prev
        : { overflow, canLeft, canRight }
    );
  }, []);

  useLayoutEffect(() => {
    checkScroll();
  }, [artifacts.length, checkScroll]);

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(checkScroll) : null;
    observer?.observe(el);
    window.addEventListener('resize', checkScroll);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', checkScroll);
    };
  }, [checkScroll]);

  useEffect(() => {
    const el = trackRef.current;
    if (!el || !selectedId) return;
    const selector = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? `[data-artifact-id="${CSS.escape(selectedId)}"]`
      : null;
    const activeEl = selector ? el.querySelector<HTMLElement>(selector) : null;
    activeEl?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    checkScroll();
  }, [selectedId, checkScroll]);

  if (!artifacts.length) return null;

  const showArrows = scrollState.overflow || hasPrevPage || hasNextPage;
  const scrollTrack = (direction: 'left' | 'right') => {
    const el = trackRef.current;
    if (direction === 'left') {
      if (el && scrollState.canLeft) el.scrollBy({ left: -240, behavior: 'smooth' });
      else if (hasPrevPage) onPrevPage?.();
    } else {
      if (el && scrollState.canRight) el.scrollBy({ left: 240, behavior: 'smooth' });
      else if (hasNextPage) onNextPage?.();
    }
  };

  return <div className={`generation-history-rail${className ? ` ${className}` : ''}`} role="group" aria-label={label} style={style}>
    {showArrows && (
      <button
        type="button"
        className="filmstrip-nav-btn is-left"
        aria-label="Scroll thumbnails left"
        disabled={!scrollState.canLeft && !hasPrevPage}
        onClick={() => scrollTrack('left')}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="15 18 9 12 15 6" />
        </svg>
      </button>
    )}
    <div
      ref={trackRef}
      className="generation-history-rail-track"
      onScroll={checkScroll}
      onWheel={event => {
        const el = trackRef.current;
        if (el && event.deltaY !== 0 && el.scrollWidth > el.clientWidth + 2) {
          el.scrollLeft += event.deltaY;
        }
      }}
    >
      {artifacts.map((artifact, index) => <ArtifactThumbnail key={artifact.id} artifact={artifact}
        itemNumber={showNumbers ? (artifact.itemNumber ?? index + 1) : undefined}
        selected={artifact.id === selectedId} onSelect={onSelect} />)}
    </div>
    {showArrows && (
      <button
        type="button"
        className="filmstrip-nav-btn is-right"
        aria-label="Scroll thumbnails right"
        disabled={!scrollState.canRight && !hasNextPage}
        onClick={() => scrollTrack('right')}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="9 18 15 12 9 6" />
        </svg>
      </button>
    )}
  </div>;
}
