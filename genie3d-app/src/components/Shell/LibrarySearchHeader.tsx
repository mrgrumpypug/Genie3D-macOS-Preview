import { useRef } from 'react';
import type { ReactNode } from 'react';

export type LibrarySearchScope = 'all' | 'media' | 'projects';
const scopes = [
  { value: 'all', label: 'All' },
  { value: 'media', label: 'Media Library' },
  { value: 'projects', label: 'Projects' },
] as const;

export function LibrarySearchHeader({ query, onQueryChange, scope, onScopeChange, controls }: {
  query: string; onQueryChange: (query: string) => void;
  scope: LibrarySearchScope; onScopeChange: (scope: LibrarySearchScope) => void;
  controls: ReactNode;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return <>
    <div className="library-search-field">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" /></svg>
      <input ref={inputRef} autoFocus type="text" role="searchbox" className="drawer-search-input" aria-label="Search media and projects" placeholder="Search" spellCheck={false} value={query} onChange={event => onQueryChange(event.target.value)} />
      {query && <button type="button" className="expanded-search-clear" aria-label="Clear search" onClick={() => { onQueryChange(''); inputRef.current?.focus(); }}>×</button>}
    </div>
    <div className="library-search-navigation">
      <div className="library-search-segments" role="group" aria-label="Search in">
      {scopes.map((item, index) => <button key={item.value} type="button" aria-pressed={scope === item.value} onClick={() => onScopeChange(item.value)} onKeyDown={event => {
        let next: number;
        if (event.key === 'ArrowRight') next = (index + 1) % scopes.length;
        else if (event.key === 'ArrowLeft') next = (index + scopes.length - 1) % scopes.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = scopes.length - 1;
        else return;
        event.preventDefault();
        onScopeChange(scopes[next].value);
        event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button')[next]?.focus();
      }}>{item.label}</button>)}
      </div>
      <div className="library-search-view-controls">{controls}</div>
    </div>
  </>;
}
