import { useEffect, useRef, useState } from 'react';
import { useExpandedView } from '../../store/useExpandedView';
import type { HTMLAttributes, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ExpandViewIcon } from '../icons/ToolIcons';
import { LIBRARY_SORT_OPTIONS } from '../libraryView';
import type { LibrarySort } from '../libraryView';

export function LibraryViewControls({ label, sort, onSort, view, onView, expanded, onExpand, expandRef }: {
  label: string; sort: LibrarySort; onSort: (sort: LibrarySort) => void;
  view: 'list' | 'grid'; onView: (view: 'list' | 'grid') => void;
  expanded: boolean; onExpand: () => void; expandRef: RefObject<HTMLButtonElement | null>;
}) {
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const sortRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!position) return;
    menuRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    const outside = (event: PointerEvent) => {
      const node = event.target as Node;
      if (!menuRef.current?.contains(node) && !sortRef.current?.contains(node)) setPosition(null);
    };
    const close = () => setPosition(null);
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [position]);
  const icon = (kind: 'sort' | 'list' | 'grid') => <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    {kind === 'sort' ? <><path d="M4 6h12M4 12h8M4 18h4m7-3 3 3 3-3m-3-6v9" /></> : kind === 'list'
      ? <path d="M4 6h16M4 12h16M4 18h16" />
      : <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>}
  </svg>;
  return <div className="projects-view-controls" role="group" aria-label={`${label} controls`}>
    <button ref={sortRef} type="button" className={`view-control-btn ${position ? 'is-active' : ''}`} aria-label={`Sort ${label.toLowerCase()}`} title={`Sort ${label.toLowerCase()}`} aria-haspopup="menu" aria-expanded={Boolean(position)} onClick={() => {
      const rect = sortRef.current!.getBoundingClientRect();
      setPosition(position ? null : { top: Math.min(rect.bottom + 4, window.innerHeight - 155), left: Math.max(8, Math.min(rect.right - 160, window.innerWidth - 168)) });
    }}>{icon('sort')}</button>
    {(['list', 'grid'] as const).map(mode => <button key={mode} type="button" className={`view-control-btn ${view === mode ? 'is-active' : ''}`} aria-label={`${mode === 'list' ? 'List' : 'Grid'} view`} title={`${mode === 'list' ? 'List' : 'Grid'} view`} aria-pressed={view === mode} onClick={() => onView(mode)}>{icon(mode)}</button>)}
    {!expanded && <button ref={expandRef} type="button" className="view-control-btn" aria-label={`Expand ${label.toLowerCase()}`} title={`Expand ${label.toLowerCase()}`} onClick={onExpand}><ExpandViewIcon size={14} /></button>}
    {position && createPortal(<div ref={menuRef} className="sort-dropdown-menu library-sort-menu" role="menu" aria-label={`Sort ${label.toLowerCase()}`} style={{ position: 'fixed', ...position, right: 'auto', zIndex: 12000 }} onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); setPosition(null); sortRef.current?.focus(); }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const buttons = [...menuRef.current!.querySelectorAll<HTMLButtonElement>('button')];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
      }
    }}>{LIBRARY_SORT_OPTIONS.map(option => <button key={option.value} type="button" role="menuitemradio" aria-checked={sort === option.value} className={`sort-dropdown-item ${sort === option.value ? 'is-selected' : ''}`} onClick={() => { onSort(option.value); setPosition(null); sortRef.current?.focus(); }}>{option.label}{sort === option.value && <span className="sort-check">✓</span>}</button>)}</div>, document.body)}
  </div>;
}

/** Shared toolbar for expanded browsers: search on the left, actions on the right. */
export function ExpandedViewToolbar({ label, query, onQueryChange, actions, controls }: {
  label: string; query: string; onQueryChange: (query: string) => void;
  actions?: ReactNode; controls: ReactNode;
}) {
  return <div className="expanded-view-toolbar">
    <div className="drawer-search-container expanded-view-search">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
      </svg>
      <input type="text" role="searchbox" className="drawer-search-input" placeholder="Search" aria-label={`Search ${label.toLowerCase()}`} spellCheck={false}
        value={query} onChange={event => onQueryChange(event.target.value)} />
      {query && <button type="button" className="expanded-search-clear" aria-label={`Clear ${label.toLowerCase()} search`} title="Clear search" onClick={() => onQueryChange('')}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
      </button>}
    </div>
    <div className="expanded-view-actions">{actions}{controls}</div>
  </div>;
}

export function ExpandedLibraryDialog({ label, onClose, dialogRef, returnFocusRef, children, headerContent, allowStageNavigation = false, ...events }: {
  label: string; onClose: () => void; dialogRef: RefObject<HTMLDivElement | null>;
  returnFocusRef: RefObject<HTMLElement | null>; children: ReactNode; headerContent?: ReactNode; allowStageNavigation?: boolean;
} & Pick<HTMLAttributes<HTMLDivElement>, 'onPointerDown' | 'onClickCapture' | 'onLostPointerCapture'>) {
  useExpandedView();
  useEffect(() => {
    const returnFocus = returnFocusRef.current;
    dialogRef.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
      if (event.key !== 'Tab' || !dialogRef.current || allowStageNavigation) return;
      const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex="0"]')].filter(element => element.getClientRects().length > 0 && !element.matches(':disabled') && getComputedStyle(element).visibility !== 'hidden' && !element.closest('[inert]'));
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialogRef.current)) { event.preventDefault(); first?.focus(); }
    };
    window.addEventListener('keydown', keydown);
    return () => { window.removeEventListener('keydown', keydown); returnFocus?.focus(); };
  }, [dialogRef, returnFocusRef, onClose, allowStageNavigation]);
  return createPortal(<div className={`media-library-backdrop${allowStageNavigation ? ' allows-stage-navigation' : ''}`} onPointerDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={dialogRef} className="media-library-dialog" role="dialog" aria-modal={!allowStageNavigation} aria-label={label} tabIndex={-1} {...events}>
      <header className={headerContent ? 'library-search-header' : undefined}>{headerContent ?? <h2>{label}</h2>}<button type="button" className="library-dialog-close" aria-label={`Close ${label.toLowerCase()}`} onClick={onClose}>×</button></header>
      {children}
    </div>
  </div>, document.body);
}
