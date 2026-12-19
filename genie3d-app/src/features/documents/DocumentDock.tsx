import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useDevStore } from '../../store/useDevStore';
import { closeDocuments, DocumentView, openDocument, reopenDocument, rememberOpenProjectImages } from './registry';
import { useDocumentDock } from './store';
import { useStageNavigation } from '../navigation/store';
import { installDocumentShortcuts } from './interaction';
import './documents.css';

function DocumentTabIcon({ type, icon }: { type: string; icon?: string }) {
  if (icon) return <span className="document-tab-icon" aria-hidden="true">{icon}</span>;
  if (type === 'model') {
    return (
      <svg className="document-tab-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
        <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
        <line x1="12" y1="22.08" x2="12" y2="12" />
      </svg>
    );
  }
  return (
    <svg className="document-tab-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
      <circle cx="8.5" cy="8.5" r="1.5" />
      <polyline points="21 15 16 10 5 21" />
    </svg>
  );
}

class DocumentBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <p className="document-message" role="alert">This preview could not be displayed. Close and reopen this tab to try again.</p> : this.props.children;
  }
}

/** Keep input ownership with the mounted dock, including during development refreshes. */
function useDocumentShortcuts() {
  const dock = useDevStore(state => state.experimentalDocumentDock);
  const visible = useDocumentDock(state => state.visible);
  const expanded = useDocumentDock(state => state.expanded);
  const setExpanded = useDocumentDock(state => state.setExpanded);
  const leaveExpanded = useRef<() => boolean>(() => false);
  useLayoutEffect(() => {
    leaveExpanded.current = () => {
      if (!dock || !visible || !expanded) return false;
      setExpanded(false); return true;
    };
  }, [dock, visible, expanded, setExpanded]);
  useEffect(() => {
    return installDocumentShortcuts(window, {
      history: true, dock, go: direction => { void useStageNavigation.getState().go(direction); },
      reopen: reopenDocument, leaveExpanded: () => leaveExpanded.current(),
    });
  }, [dock]);
}

export function DocumentNavigationControls() {
  const error = useStageNavigation(state => state.error);
  if (!error) return null;
  return <div className="document-navigation" role="group" aria-label="Document navigation">
    {error && <button className="btn btn-ghost document-navigation-error" type="button" title={error} onClick={() => useStageNavigation.setState({ error: '' })}><span role="alert">{error}</span> ×</button>}
  </div>;
}

export function DocumentOpenButton({ onOpen }: { onOpen: () => void }) {
  const enabled = useDevStore(state => state.experimentalDocumentDock);
  return enabled ? <button type="button" className="btn btn-ghost document-open-action" title="Preview" aria-label="Preview"
    onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
    onDoubleClick={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); onOpen(); }}><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M15 4v16"/></svg></button> : null;
}

export function useDocumentLayout(): { className: string; style: CSSProperties } {
  const enabled = useDevStore(state => state.experimentalDocumentDock);
  const visible = useDocumentDock(state => state.visible);
  const width = useDocumentDock(state => state.width);
  const expanded = useDocumentDock(state => state.expanded);
  return { className: enabled && visible ? `document-dock-open${expanded ? ' document-dock-expanded' : ''}` : '', style: { '--document-width': `${width}px` } as CSSProperties };
}

export function DocumentDock() {
  useDocumentShortcuts();
  const enabled = useDevStore(state => state.experimentalDocumentDock);
  useEffect(() => { if (enabled) rememberOpenProjectImages(); }, [enabled]);
  const { tabs, active, visible, width, resize, closed, expanded, setExpanded } = useDocumentDock();
  const panel = useRef<HTMLElement>(null);
  const [widthLimit, setWidthLimit] = useState(4096);
  useLayoutEffect(() => {
    const container = panel.current?.parentElement;
    if (!enabled || !visible || !container) return;
    const measure = () => {
      const available = container.getBoundingClientRect().width;
      setWidthLimit(Math.max(280, Math.min(4096, Math.floor(window.matchMedia('(max-width: 1050px)').matches ? available * .94 : available - 320))));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [enabled, visible]);
  const resizeWithinWindow = (next: number) => resize(Math.min(widthLimit, next));
  const selected = tabs.find(tab => tab.id === active);
  const focusTab = (id: string) => panel.current?.querySelector<HTMLButtonElement>(`[data-tab-id="${CSS.escape(id)}"]`)?.focus();
  useEffect(() => {
    if (enabled && visible && active) focusTab(active);
  }, [enabled, visible, active]);
  const tabsRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const checkScroll = useCallback(() => {
    const el = tabsRef.current;
    if (!el) return;
    const { scrollLeft, scrollWidth, clientWidth } = el;
    setCanScrollLeft(scrollLeft > 2);
    setCanScrollRight(scrollLeft + clientWidth < scrollWidth - 2);
  }, []);

  useLayoutEffect(() => {
    checkScroll();
  }, [tabs, width, expanded, checkScroll]);

  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const observer = new ResizeObserver(checkScroll);
    observer.observe(el);
    return () => observer.disconnect();
  }, [checkScroll]);

  useEffect(() => {
    if (!active) return;
    const tabEl = tabsRef.current?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(active)}"]`);
    tabEl?.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    checkScroll();
  }, [active, checkScroll]);

  const scrollTabs = (direction: 'left' | 'right') => {
    const el = tabsRef.current;
    if (!el) return;
    const delta = direction === 'left' ? -180 : 180;
    el.scrollBy({ left: delta, behavior: 'smooth' });
  };

  if (!enabled || !visible) return null;
  return <aside ref={panel} id="document-dock" className="document-dock" aria-label="Document dock">
    <div className="document-resize" role="separator" aria-label="Resize document dock" aria-orientation="vertical" aria-valuemin={280} aria-valuemax={widthLimit} aria-valuenow={Math.min(width, widthLimit)} tabIndex={0}
      onKeyDown={event => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); resizeWithinWindow(Math.min(width, widthLimit) + (event.key === 'ArrowLeft' ? 24 : -24)); } }}
      onPointerDown={event => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId); }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) resizeWithinWindow(event.currentTarget.parentElement!.getBoundingClientRect().right - event.clientX); }}
      onPointerUp={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }} />
    <header><strong>Preview</strong><details><summary aria-label="Document dock menu" title="Document dock menu">⋯</summary><div className="popup-glass-surface document-menu">
      <button type="button" className="btn btn-ghost" disabled={!closed.length} onClick={reopenDocument}>Reopen closed tab (Ctrl+Shift+T)</button>
      <button type="button" className="btn btn-ghost" disabled={!tabs.length} onClick={() => void closeDocuments(tabs.map(tab => tab.id))}>Close all tabs</button>
    </div></details><button type="button" className="btn btn-ghost" aria-label={expanded ? 'Restore document dock width' : 'Expand document dock'} title={expanded ? 'Restore previous width' : 'Fill main workspace'} aria-pressed={expanded}
      onClick={() => setExpanded(!expanded)}>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        {expanded ? <path d="M3 8h5V3m13 13h-5v5M8 8 3 3m13 13 5 5" /> : <path d="M8 3H3v5m13 13h5v-5M3 3l6 6m12 12-6-6" />}
      </svg>
    </button></header>
    <div className="document-tabs-wrapper">
      {canScrollLeft && (
        <div className="document-tabs-scroll-fade document-tabs-scroll-left">
          <button
            type="button"
            className="document-tabs-scroll-btn"
            aria-label="Scroll tabs left"
            title="Scroll tabs left"
            onClick={() => scrollTabs('left')}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
        </div>
      )}
      <div
        ref={tabsRef}
        className="document-tabs"
        role="tablist"
        aria-label="Open documents"
        onScroll={checkScroll}
        onWheel={event => {
          if (event.deltaY !== 0 && tabsRef.current && tabsRef.current.scrollWidth > tabsRef.current.clientWidth) {
            tabsRef.current.scrollLeft += event.deltaY;
          }
        }}
        onKeyDown={event => {
          const index = tabs.findIndex(tab => tab.id === active);
          const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index - 1 + tabs.length) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
          if (next >= 0 && tabs[next]) { event.preventDefault(); void openDocument(tabs[next]); focusTab(tabs[next].id); }
        }}
      >
        {tabs.map((tab, index) => (
          <div className="document-tab" key={tab.id}>
            <button
              type="button"
              role="tab"
              id={`document-tab-${index}`}
              aria-controls="document-view"
              data-tab-id={tab.id}
              title={tab.label}
              aria-selected={tab.id === active}
              tabIndex={tab.id === active ? 0 : -1}
              onClick={() => void openDocument(tab)}
            >
              <DocumentTabIcon type={tab.type} icon={tab.icon} />
              <span>{tab.label}{tab.dirty ? ' •' : ''}</span>
            </button>
            <button
              type="button"
              className="document-tab-close"
              title={`Close ${tab.label}`}
              aria-label={`Close ${tab.label}`}
              onClick={() => void closeDocuments([tab.id])}
            >
              ×
            </button>
          </div>
        ))}
      </div>
      {canScrollRight && (
        <div className="document-tabs-scroll-fade document-tabs-scroll-right">
          <button
            type="button"
            className="document-tabs-scroll-btn"
            aria-label="Scroll tabs right"
            title="Scroll tabs right"
            onClick={() => scrollTabs('right')}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </button>
        </div>
      )}
    </div>
    <div id="document-view" role="tabpanel" tabIndex={0} aria-labelledby={selected ? `document-tab-${tabs.indexOf(selected)}` : undefined} className="document-view">
      {selected ? <DocumentBoundary key={selected.id}><DocumentView document={selected} /></DocumentBoundary> : <p className="document-message">No open documents. Preview a file or reopen a closed tab from the menu.</p>}
    </div>
  </aside>;
}
