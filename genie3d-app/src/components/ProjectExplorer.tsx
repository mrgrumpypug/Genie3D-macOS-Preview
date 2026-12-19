import { openDocument, projectDocument } from '../features/documents/registry';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDevStore } from '../store/useDevStore';
import { useProjectStore } from '../store/useProjectStore';
import { closeProjectExplorer, useProjectExplorer, type ExplorerTarget } from '../store/useProjectExplorer';
import { buildProjectTree, filterProjectTree, projectSources, projectPrompt, targetKey, type ExplorerNode } from './projectExplorerTree';
import './ProjectExplorer.css';

export function ProjectExplorerToggle() {
  const open = useProjectExplorer(s => s.open);
  return <button type="button" className={`btn btn-ghost project-explorer-toggle${open ? ' is-open' : ''}`}
    data-project-explorer-toggle data-tooltip="Show project structure" title="Show project structure"
    aria-label="Show project structure" aria-expanded={open} aria-controls="project-explorer"
    onClick={() => useProjectExplorer.getState().setOpen(!open)}>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="16" rx="3" /><path d="M9 4v16M12 9h6M12 13h4" />
    </svg><span>Project</span>
  </button>;
}

function useExplorerNarrow() {
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 899px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 899px)');
    const update = () => setNarrow(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return narrow;
}

function useAssetUrl(blob?: Blob, fallback?: string) {
  const [owned, setOwned] = useState<{ blob: Blob; url: string } | null>(null);
  useEffect(() => {
    if (!blob || fallback) return;
    const url = URL.createObjectURL(blob);
    // Object URLs are browser resources; their creation and cleanup belong to this effect.
    // oxlint-disable-next-line react/set-state-in-effect
    setOwned({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob, fallback]);
  return fallback || (owned?.blob === blob ? owned?.url : undefined);
}

function ExplorerIcon({ node }: { node: ExplorerNode }) {
  const kind = node.target?.kind;
  return <svg aria-hidden="true" className="project-tree-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    {kind === 'prompt' ? <><path d="M4 5h16v14H4zM8 9h8M8 13h5" /></>
      : kind === 'settings' ? <><path d="M4 6h16M4 12h16M4 18h16" /><path d="M8 3v6M16 9v6M10 15v6" /></>
      : kind === 'export' ? <><path d="M12 3v12m-4-4 4 4 4-4M5 15v6h14v-6" /></>
      : kind === 'mesh' || node.id === 'meshes' ? <><path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5" /></>
      : <><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8" cy="8" r="1.5" /><path d="m21 15-5-5L5 21" /></>}
  </svg>;
}

function AssetThumbnail({ node }: { node: ExplorerNode }) {
  const url = useAssetUrl(node.blob, node.preview);
  return url ? <img className="project-tree-thumbnail" src={url} alt="" loading="lazy" />
    : <ExplorerIcon node={node} />;
}

function ExplorerBranch({ node, selected, expanded, forceOpen, disabled, onSelect, depth = 0 }: {
  node: ExplorerNode; selected: string; expanded: Record<string, boolean>; forceOpen: boolean;
  disabled: boolean; onSelect: (target: ExplorerTarget) => void; depth?: number;
}) {
  const hasChildren = node.children !== undefined;
  const inline = node.inlineText !== undefined;
  const expandable = hasChildren || inline;
  const open = forceOpen || (inline ? expanded[node.id] === true : expanded[node.id] !== false);
  const toggle = () => useProjectExplorer.setState(state => ({ expanded: { ...state.expanded, [node.id]: !open } }));
  const childrenId = `project-tree-${node.id}`;
  const enabled = useDevStore(state => state.experimentalDocumentDock);
  const eligible = enabled && Boolean(projectDocument(node));
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  useEffect(() => { if (!eligible) setMenu(null); }, [eligible]);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const outside = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node) && !origin.current?.contains(event.target as Node)) setMenu(null); };
    const dismiss = () => setMenu(null);
    window.addEventListener('pointerdown', outside);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('resize', dismiss); window.removeEventListener('scroll', dismiss, true); };
  }, [menu]);
  const openMenu = (x: number, y: number, from: HTMLElement) => {
    origin.current = from;
    setMenu({ x: Math.max(8, Math.min(x, window.innerWidth - 176)), y: Math.max(8, Math.min(y, window.innerHeight - 56)) });
  };
  return <li>
    <div className={`project-tree-row${depth === 0 ? ' is-root' : ''}${!inline && selected === node.id ? ' is-selected' : ''}`} style={{ paddingLeft: 8 + depth * 12 }} onContextMenu={event => {
      if (!eligible) return;
      event.preventDefault(); event.stopPropagation(); openMenu(event.clientX, event.clientY, event.currentTarget.querySelector<HTMLElement>('.project-tree-label') || event.currentTarget);
    }}>
      {expandable ? <button type="button" className="project-tree-disclosure" aria-label={`${open ? 'Collapse' : 'Expand'} ${node.label}`}
        aria-expanded={open} aria-controls={childrenId} disabled={forceOpen}
        onClick={toggle}>
        <svg className="sidebar-disclosure" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><polyline points="9 5 16 12 9 19" /></svg>
      </button> : <span className="project-tree-spacer" />}
      <button type="button" className="project-tree-label" disabled={Boolean(node.target && disabled && !inline)}
        aria-current={!inline && selected === node.id ? 'page' : undefined} title={node.label}
        onClick={() => inline ? toggle() : node.target ? onSelect(node.target) : toggle()}
        onKeyDown={event => { if (eligible && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) { event.preventDefault(); event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect(); openMenu(rect.left + 16, rect.bottom, event.currentTarget); } }}
        aria-expanded={inline || (!node.target && hasChildren) ? open : undefined}
        aria-controls={expandable ? childrenId : undefined}>
        {node.target ? <AssetThumbnail node={node} /> : <ExplorerIcon node={node} />}
        <span className="project-tree-name">{node.label}</span>{node.edited && <small>Edited</small>}
        {hasChildren && <small className="sidebar-section-count">{node.children!.length}</small>}
      </button>
      {eligible && <div className={`project-actions project-tree-actions${menu ? ' is-open' : ''}`}>
        <button type="button" className="project-more" aria-label={`Options for ${node.label}`} aria-haspopup="menu" aria-expanded={Boolean(menu)}
          onClick={event => { event.stopPropagation(); if (menu) setMenu(null); else { const rect = event.currentTarget.getBoundingClientRect(); openMenu(rect.right - 168, rect.bottom + 3, event.currentTarget); } }}>⋯</button>
      </div>}
    </div>
    {inline && open && <p id={childrenId} className="project-tree-prompt" style={{ marginLeft: 28 + depth * 12 }}>{node.inlineText}</p>}
    {eligible && menu && createPortal(<div ref={menuRef} className="project-options project-tree-options" role="menu" aria-label={`Options for ${node.label}`} style={{ position: 'fixed', left: menu.x, top: menu.y, right: 'auto', width: 168, maxWidth: 'calc(100vw - 16px)', zIndex: 12000 }} onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setMenu(null); origin.current?.focus(); }
      else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) { event.preventDefault(); event.stopPropagation(); menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus(); }
    }}><button type="button" role="menuitem" onClick={() => { setMenu(null); const document = projectDocument(node); if (document) void openDocument(document); }}>Preview</button></div>, document.body)}
    {hasChildren && open && <ul id={childrenId}>
      {node.children!.length ? node.children!.map(child => <ExplorerBranch key={child.id} node={child} selected={selected}
        expanded={expanded} forceOpen={forceOpen} disabled={disabled} onSelect={onSelect} depth={depth + 1} />)
        : <li className="project-tree-empty">{node.empty || 'No saved items.'}</li>}
    </ul>}
  </li>;
}

export function ProjectExplorer({ current, blockedReason, onNavigate }: {
  current: ExplorerTarget | null; blockedReason: string; onNavigate: (target: ExplorerTarget) => Promise<boolean>;
}) {
  const project = useProjectStore();
  const { open, expanded, navigating, error, editorBlockedReason } = useProjectExplorer();
  const navigationBlocked = blockedReason || editorBlockedReason;
  const narrow = useExplorerNarrow();
  const [query, setQuery] = useState('');
  const panel = useRef<HTMLElement>(null);
  const tree = useMemo(() => filterProjectTree(buildProjectTree(project), query), [project, query]);
  const selected = project.isHubOpen ? 'export' : targetKey(current);
  const currentKind = current?.kind;
  const currentId = current && 'id' in current ? current.id : undefined;
  useEffect(() => {
    const ancestors = currentKind === 'source' || currentKind === 'cutter-source' || currentKind === 'prompt' ? ['sources']
      : currentKind === 'cutter-view' ? ['cutter']
      : currentKind === 'mesh' ? ['meshes'] : currentKind === 'concept' || currentKind === 'mask'
        ? ['concepts', `concept-${currentId}`] : [];
    useProjectExplorer.setState(state => ({ expanded: { ...state.expanded, ...Object.fromEntries(ancestors.map(id => [id, true])) } }));
  }, [currentKind, currentId]);
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLInputElement>('input')?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeProjectExplorer(); }
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [open]);
  useEffect(() => {
    if (open) panel.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [open, selected]);
  if (!open) return null;
  const select = async (target: ExplorerTarget) => {
    if (await onNavigate(target)) {
      if (narrow) closeProjectExplorer();
    }
  };
  return <>
    {narrow && <button type="button" className="project-explorer-backdrop" aria-label="Close project structure" onClick={closeProjectExplorer} />}
    <aside id="project-explorer" className="project-explorer" aria-label="Project structure" ref={panel}>
      <header><div><small>PROJECT STRUCTURE</small><strong title={project.projectName}>{project.projectName || 'Untitled project'}</strong></div>
        <button type="button" className="btn btn-ghost" aria-label="Close project structure" onClick={closeProjectExplorer}>×</button></header>
      <div className="drawer-search-container project-explorer-search">
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
          <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>
        <input type="text" className="drawer-search-input" aria-label="Search project" placeholder="Search" spellCheck={false} value={query} onChange={event => setQuery(event.target.value)} />
        {query && <button type="button" aria-label="Clear project search" title="Clear search" onClick={() => setQuery('')}>
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>}</div>
      {(navigationBlocked || navigating) && <p className="project-explorer-note" role="status">{navigating ? 'Preserving edits…' : navigationBlocked}</p>}
      {error && <p className="project-explorer-error" role="alert">{error}</p>}
      <nav aria-label="Project contents"><ul>{tree.map(node => <ExplorerBranch key={node.id} node={node} selected={selected}
        expanded={expanded} forceOpen={Boolean(query.trim())} disabled={Boolean(navigationBlocked || navigating)} onSelect={target => void select(target)} />)}</ul>
        {!tree.length && <p className="project-tree-empty" role="status">No matching items.</p>}</nav>
    </aside>
  </>;
}

export function ProjectAssetView({ target }: { target: ExplorerTarget }) {
  const project = useProjectStore();
  const cutterImage = target.kind === 'cutter-source' ? project.cutterProject?.images[target.role] : undefined;
  const source = target.kind === 'source' ? projectSources(project)[target.index]
    : cutterImage ? { blob: cutterImage.blob, label: target.kind === 'cutter-source' ? { original: 'Original image', image: 'Prepared image', drawing: 'Detail drawing' }[target.role] : '', url: undefined } : undefined;
  const url = useAssetUrl(source?.blob, source?.url);
  const mesh = project.meshVersions.find(item => item.id === project.activeMeshId);
  const settings = mesh?.generation;
  const settingsRows = project.cutterProject ? Object.entries(project.cutterProject.design.settings) : [
    ['Model', settings?.model_version || settings?.model_id], ['Steps', settings?.steps],
    ['Guidance', settings?.guidance], ['Resolution', settings?.octree_res],
    ['Source images', settings?.input_count], ['Seed', settings?.seed],
    ['Textures', settings?.generate_texture ?? settings?.generateTexture], ['CADFit', settings?.cadfit],
  ].filter(([, value]) => value !== undefined && value !== null);
  return <div className="project-asset-view">
    <header className="project-workflow-toolbar project-asset-toolbar"><ProjectExplorerToggle /></header>
    <main>{target.kind === 'settings' ? <section><h2>{project.cutterProject ? 'Cutter settings (mm)' : 'Generation settings'}</h2><p>{project.cutterProject ? project.projectName : mesh?.label || 'No model selected'}</p>
      {settingsRows.length ? <dl>{settingsRows.map(([key, value]) => <div key={String(key)}>
        <dt>{String(key)}</dt><dd>{typeof value === 'boolean' ? value ? 'On' : 'Off' : String(value)}</dd></div>)}</dl>
        : <p>No generation settings were saved for this version.</p>}</section>
      : target.kind === 'prompt' ? <section><h2>Source prompt</h2><p className="project-source-prompt">{projectPrompt(project) || 'No source prompt saved.'}</p></section>
        : <><h2>{source?.label || 'Source unavailable'}</h2>{url ? <img key={url} src={url} alt={source?.label || 'Original image'} onError={event => { event.currentTarget.hidden = true; event.currentTarget.nextElementSibling?.removeAttribute('hidden'); }} /> : null}
          <p hidden={Boolean(url)}>This source image is unavailable.</p></>}
    </main>
  </div>;
}
