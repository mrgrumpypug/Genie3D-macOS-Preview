import { openDocument, mediaDocument } from '../../features/documents/registry';
import { useDevStore } from '../../store/useDevStore';
import { createPortal } from 'react-dom';
import { LibraryViewControls, ExpandedLibraryDialog } from './LibraryBrowserControls';
import { LibrarySearchHeader } from './LibrarySearchHeader';
import type { LibrarySearchScope } from './LibrarySearchHeader';
import { sortLibraryItems, filterLibraryItems } from '../libraryView';
import type { LibrarySort } from '../libraryView';
import React, { useState, useRef, useEffect, useMemo, useCallback, useId } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import {
  useProjectLibraryStore,
  type ProjectItem,
} from '../../store/useProjectLibraryStore';
import { useProjectStore } from '../../store/useProjectStore';
import { useProjectSessions } from '../../features/projects/projectSessions';
import type { ProjectSession } from '../../features/projects/projectSessions';
import { projectEntries } from '../../features/projects/projectEntries';
import { GenerationMiniPlayer } from '../../features/projects/GenerationMiniPlayer';
import { NotificationsPopover } from '../../features/notifications/NotificationsPopover';
import { useNotificationsStore } from '../../features/notifications/useNotificationsStore';
import { ScheduledSection } from '../../features/schedules/ScheduledSection';
import { useSchedulesStore } from '../../features/schedules/useSchedulesStore';
import type { BatchGroup } from '../../features/batch/batchApi';
import type { BatchItem } from '../../features/batch/batchApi';
import {
  resolveLiveProjectPreview,
  resolveGroupId,
  resolveGroupItemCount,
  resolveGroupChildProjectPath,
  groupItemPreviewUrl,
  groupItemHasPreview,
  isGroupActiveStatus,
  formatGroupChildLabel,
  normalizePathForCompare,
  type SidebarBatchGroup,
} from './projectHubPreview';
import { useMediaLibraryStore, type MediaItem } from '../../store/useMediaLibraryStore';
import { createMediaSelectionGesture } from '../mediaSelectionGesture';
import type { SelectionBox } from '../mediaSelectionGesture';
import { MEDIA_LIBRARY_DRAG_TYPE, mediaDragIds, nextMediaSelection } from '../mediaLibraryInteractions';

function SidebarFolderContent({ id, open, children }: {
  id: string;
  open: boolean;
  children: React.ReactNode;
}) {
  const reducedMotion = useReducedMotion();
  return (
    <motion.div
      id={id}
      className="sidebar-folder-content"
      initial={false}
      animate={{ height: open ? 'auto' : 0, opacity: open ? 1 : 0 }}
      transition={{ duration: reducedMotion ? 0 : 0.18, ease: 'easeInOut' }}
      style={{ overflow: 'hidden', flexShrink: 0 }}
      inert={!open}
      aria-hidden={!open}
    >
      <div className="sidebar-submenu">{children}</div>
    </motion.div>
  );
}

export function ProjectNameTicker({ name, className = '' }: { name: string; className?: string }) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(0);

  const measure = useCallback(() => {
    if (!containerRef.current || !textRef.current) return;
    const cWidth = containerRef.current.clientWidth;
    const sWidth = textRef.current.scrollWidth;
    const diff = sWidth - cWidth;
    setOverflow(diff > 2 ? diff + 8 : 0);
  }, []);

  useEffect(() => {
    measure();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && containerRef.current) {
      ro = new ResizeObserver(measure);
      ro.observe(containerRef.current);
    }
    return () => ro?.disconnect();
  }, [name, measure]);

  const isOverflowing = overflow > 0;
  const duration = Math.max(3.8, Math.min(8.5, (overflow / 28) + 2.6));

  return (
    <span
      ref={containerRef}
      onMouseEnter={measure}
      className={`project-list-name ${isOverflowing ? 'is-overflowing' : ''} ${className}`}
      style={isOverflowing ? ({
        '--ticker-distance': `${overflow}px`,
        '--ticker-duration': `${duration.toFixed(2)}s`,
      } as React.CSSProperties) : undefined}
    >
      <span ref={textRef} className="project-name-ticker-text">
        {name}
      </span>
    </span>
  );
}

function FolderPlaceholderIcon({ label = 'No saved subject preview' }: { label?: string }) {
  return (
    <div className="folder-empty-placeholder" aria-label={label}>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
        <polygon points="12 2 2 7 12 12 22 7 12 2" /><polyline points="2 17 12 22 22 17" /><polyline points="2 12 12 17 22 12" />
      </svg>
    </div>
  );
}

function useLivePreviewUrl(url?: string, blob?: Blob): string | undefined {
  const [owned, setOwned] = useState<{ blob: Blob; url: string } | null>(null);
  useEffect(() => {
    if (url || !blob) return;
    const objectUrl = URL.createObjectURL(blob);
    // Object URLs are browser resources; their creation and cleanup belong to this effect.
    // oxlint-disable-next-line react/set-state-in-effect
    setOwned({ blob, url: objectUrl });
    return () => URL.revokeObjectURL(objectUrl);
  }, [url, blob]);
  return url || (owned && owned.blob === blob ? owned.url : undefined);
}

function LiveFolderSubject({ name, url, blob }: { name: string; url?: string; blob?: Blob }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = useLivePreviewUrl(url, blob);
  if (!src || failedSrc === src) return <FolderPlaceholderIcon label="Unsaved project preview" />;
  return (
    <img
      src={src}
      alt={name}
      className="folder-thumbnail-img"
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailedSrc(src)}
    />
  );
}

function StandaloneUnsavedFolderSubject({ name }: { name: string }) {
  const activeConceptId = useProjectStore((s) => s.activeConceptId);
  const conceptIterations = useProjectStore((s) => s.conceptIterations);
  const activeMeshId = useProjectStore((s) => s.activeMeshId);
  const meshVersions = useProjectStore((s) => s.meshVersions);
  const sourceAsset = useProjectStore((s) => s.sourceAsset);
  const multiFiles = useProjectStore((s) => s.multiFiles);
  const cutterProject = useProjectStore((s) => s.cutterProject);
  const preview = resolveLiveProjectPreview({
    activeConceptId,
    conceptIterations,
    activeMeshId,
    meshVersions,
    sourceAsset,
    multiFiles,
    cutterProject,
  });
  return <LiveFolderSubject name={name} url={preview.url} blob={preview.blob} />;
}

function GroupFolderGlyph({ size = 15, open = false }: { size?: number; open?: boolean }) {
  return (
    <svg
      className={`project-folder-icon${open ? ' is-open' : ''}`}
      data-folder-state={open ? 'open' : 'closed'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {open ? (
        <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
      ) : (
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
      )}
    </svg>
  );
}

function FolderSubject({ project }: { project: ProjectItem }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = project.thumbnailUrl
    || project.thumbnail_url
    || `http://127.0.0.1:8765/project/library/thumbnail?path=${encodeURIComponent(project.path)}&revision=${project.modifiedAt}`;
  if (failedSrc === src) {
    return project.kind === 'group'
      ? <div className="folder-empty-placeholder" aria-label="Group folder"><GroupFolderGlyph size={20} /></div>
      : <FolderPlaceholderIcon />;
  }
  return <img src={src} alt={project.name} className="folder-thumbnail-img" loading="lazy" decoding="async" draggable={false} onError={() => setFailedSrc(src)} />;
}

function GroupChildListThumb({ groupId, item, index, label }: { groupId: string; item: BatchItem; index: number; label: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const hasPreview = groupItemHasPreview(item);
  const src = hasPreview ? groupItemPreviewUrl(groupId, item) : null;
  if (!src || failedSrc === src) {
    return <span className="project-group-child-index" aria-hidden="true">{index + 1}</span>;
  }
  return (
    <span className="project-group-child-thumb-wrap" aria-hidden="true">
      <img
        src={src}
        alt={label}
        className="project-group-child-thumb"
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => setFailedSrc(src)}
      />
    </span>
  );
}

function GroupChildGridThumb({ groupId, item, label }: { groupId: string; item: BatchItem; label: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const hasPreview = groupItemHasPreview(item);
  const src = hasPreview ? groupItemPreviewUrl(groupId, item) : null;
  if (!src || failedSrc === src) return <FolderPlaceholderIcon label={label} />;
  return (
    <img
      src={src}
      alt={label}
      className="folder-thumbnail-img"
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailedSrc(src)}
    />
  );
}

export interface ProjectHubContentProps {
  /** True when rendering inside the on-hover sneak peek overlay */
  isPreview?: boolean;
  /** Callback when user clicks 'New project' */
  onStartNew?: () => void;
  /** Callback when user selects a project */
  onSelectProject?: (name: string) => void;
}

export const ProjectHubContent: React.FC<ProjectHubContentProps> = ({
  isPreview = false,
  onStartNew,
  onSelectProject,
}) => {
  const {
    projects,
    trashItems,
    trashCount,
    viewMode,
    sortOption,
    searchQuery,
    setViewMode,
    setSortOption,
    refresh, renameProject, deleteProject, restoreTrash, emptyTrash, error: libraryError,
  } = useProjectLibraryStore();

  const activeProjectName = useProjectStore((s) => s.projectName);
  const sessions = useProjectSessions(s => s.sessions);
  const activeSessionId = useProjectSessions(s => s.activeId);
  const selectSession = (id: string) => window.dispatchEvent(new CustomEvent('genie:open-project-session', { detail: id }));
  const sessionForPath = (path: string) => sessions.find(session => session.project.getState().projectFilePath.toLowerCase() === path.toLowerCase());
  const activity = (session?: ProjectSession) => session?.status === 'running'
    ? <span className="project-generation-spinner" role="status" aria-label="Generating" />
    : session?.status === 'queued' ? <span className="project-generation-queued">On hold</span> : null;
  const activePath = useProjectStore((s) => s.projectFilePath);
  const projectFolder = useProjectStore((s) => s.projectPath);
  const meshVersionsCount = useProjectStore((s) => s.meshVersionsCount);
  const recoveredSession = useProjectStore((s) => s.recoveredSession);
  const checkAutosaveRecovery = useProjectStore((s) => s.checkAutosaveRecovery);
  const restoreAutosavedSession = useProjectStore((s) => s.restoreAutosavedSession);
  const discardAutosavedSession = useProjectStore((s) => s.discardAutosavedSession);
  const [menu, setMenu] = useState<string | null>(null);
  const [menuPosition, setMenuPosition] = useState({ top: 0, left: 0 });
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [drilledGroupId, setDrilledGroupId] = useState<string | null>(null);
  const [activeGroupItemId, setActiveGroupItemId] = useState<string | null>(null);
  const [groupEntries, setGroupEntries] = useState<Record<string, { group?: SidebarBatchGroup; loading: boolean; error?: string }>>({});
  const updateQueueGroup = useCallback((updated: BatchGroup) => setGroupEntries(previous => ({
    ...previous,
    [updated.id]: { ...previous[updated.id], group: { ...previous[updated.id]?.group, ...updated, items: updated.items ?? previous[updated.id]?.group?.items }, loading: false },
  })), []);
  const fetchGroupDetails = useCallback(async (groupId: string, silent = false) => {
    if (!silent) {
      setGroupEntries(prev => ({
        ...prev,
        [groupId]: { group: prev[groupId]?.group, loading: true, error: undefined },
      }));
    }
    try {
      const response = await fetch(`http://127.0.0.1:8765/batches/${encodeURIComponent(groupId)}?offset=0&limit=200`);
      const body = await response.json();
      if (!response.ok) {
        throw new Error(typeof body?.detail === 'string' ? body.detail : 'Failed to load folder items.');
      }
      setGroupEntries(prev => ({
        ...prev,
        [groupId]: { group: body as SidebarBatchGroup, loading: false, error: undefined },
      }));
    } catch (error) {
      setGroupEntries(prev => ({
        ...prev,
        [groupId]: {
          group: prev[groupId]?.group,
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        },
      }));
    }
  }, []);
  const inspectQueueGroup = useCallback((id: string) => fetchGroupDetails(id, true), [fetchGroupDetails]);
  const hasGroups = projects.some(project => project.kind === 'group');
  useEffect(() => {
    if (!hasGroups) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const response = await fetch('http://127.0.0.1:8765/batches?limit=200', { signal: controller.signal });
        if (!response.ok) return;
        const data = await response.json();
        if (!controller.signal.aborted && Array.isArray(data.groups)) setGroupEntries(previous => {
          const next = { ...previous };
          for (const group of data.groups as BatchGroup[]) next[group.id] = { ...previous[group.id], group: { ...previous[group.id]?.group, ...group }, loading: false };
          return next;
        });
      } catch { /* Existing per-folder fetch exposes errors when opened. */ }
      finally { if (!controller.signal.aborted) timer = setTimeout(poll, 5000); }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [hasGroups]);
  const [mediaViewMode, setMediaViewMode] = useState<'list' | 'grid'>('list');
  const [searchOpen, setSearchOpen] = useState(false);
  const [librarySearch, setLibrarySearch] = useState('');
  const [searchScope, setSearchScope] = useState<LibrarySearchScope>('all');
  const searchDialogRef = useRef<HTMLDivElement>(null);
  const searchResultsRef = useRef<HTMLDivElement>(null);
  const [searchFadeClass, setSearchFadeClass] = useState('');
  const updateSearchScrollState = useCallback(() => {
    const el = searchResultsRef.current;
    if (!el) return;
    const canUp = el.scrollTop > 4;
    const canDown = el.scrollHeight - el.clientHeight - el.scrollTop > 4;
    setSearchFadeClass(canUp && canDown ? 'has-fade-both' : canUp ? 'has-fade-top' : canDown ? 'has-fade-bottom' : '');
  }, []);
  useEffect(() => {
    const el = searchResultsRef.current;
    if (!el) return;
    updateSearchScrollState();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateSearchScrollState);
    observer.observe(el);
    // Sections can grow after filtering, view changes or thumbnail loading.
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  });
  const searchOrigin = useRef<LibrarySearchScope | null>(null);
  const searchReturnFocusRef = useRef<HTMLButtonElement | null>(null);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const [mediaSort, setMediaSort] = useState<LibrarySort>('recent');
  const expandProjectsButtonRef = useRef<HTMLButtonElement>(null);
  const searchProjectsButtonRef = useRef<HTMLButtonElement>(null);
  const expandMediaButtonRef = useRef<HTMLButtonElement>(null);
  const openSearch = (scope: LibrarySearchScope) => {
    searchOrigin.current = scope;
    searchReturnFocusRef.current = scope === 'all' ? searchProjectsButtonRef.current : scope === 'media' ? expandMediaButtonRef.current : expandProjectsButtonRef.current;
    setSearchScope(scope);
    setMediaViewMode('grid');
    setSearchOpen(true);
  };
  useEffect(() => {
    if (searchOpen) searchDialogRef.current?.querySelector<HTMLInputElement>('[role="searchbox"]')?.focus();
    else if (searchOrigin.current) {
      // Media controls remount when the shared browser returns to the sidebar.
      const trigger = searchOrigin.current === 'all' ? searchProjectsButtonRef.current : searchOrigin.current === 'media' ? expandMediaButtonRef.current : expandProjectsButtonRef.current;
      trigger?.focus();
    }
  }, [searchOpen]);
  const documentDockEnabled = useDevStore(state => state.experimentalDocumentDock);
  const [mediaMenu, setMediaMenu] = useState<string | null>(null);
  const mediaMenuElement = useRef<HTMLDivElement>(null);
  const mediaMenuOrigin = useRef<HTMLElement | null>(null);
  const [mediaMenuPosition, setMediaMenuPosition] = useState({ top: 0, left: 0 });
  const [action, setAction] = useState<{ kind: 'rename' | 'delete'; project: ProjectItem } | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [expandedSection, setExpandedSection] = useState<'media' | 'scheduled' | 'trash' | null>(null);
  const showMediaLibrary = expandedSection === 'media';
  const showScheduled = expandedSection === 'scheduled';
  const showRecentlyDeleted = expandedSection === 'trash';
  const toggleSection = (section: NonNullable<typeof expandedSection>) => {
    setExpandedSection(current => current === section ? null : section);
  };
  const notificationsButtonRef = useRef<HTMLButtonElement>(null);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const unreadNotifications = useNotificationsStore(state => state.unreadCount);
  const schedules = useSchedulesStore(state => state.schedules);
  const remoteCount = useSchedulesStore(state => state.remoteWork.length);
  const activeScheduleCount = useMemo(
    () => remoteCount + schedules.filter(item => item.enabled || item.status === 'RUNNING').length,
    [remoteCount, schedules],
  );
  const batchGroups = useMemo(
    () => Object.values(groupEntries).flatMap(entry => (entry.group ? [entry.group] : [])),
    [groupEntries],
  );
  useEffect(() => {
    if (isPreview) return;
    const timer = window.setInterval(() => {
      const store = useSchedulesStore.getState();
      if (!store.loading) void store.refresh();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [isPreview]);
  useEffect(() => {
    if (isPreview) return;
    const store = useNotificationsStore.getState();
    store.acquireStream();
    void useSchedulesStore.getState().refresh();
    const onFocus = () => {
      void useNotificationsStore.getState().refresh();
      void useSchedulesStore.getState().refresh();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('genie3d:api-reconnected', onFocus);
    return () => {
      store.releaseStream();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('genie3d:api-reconnected', onFocus);
    };
  }, [isPreview]);
  const submenuId = useId();
  const mediaFileInputRef = useRef<HTMLInputElement>(null);
  const mediaImportButtonRef = useRef<HTMLButtonElement>(null);
  const mediaSelectionAnchorRef = useRef<string | null>(null);

  const {
    items: mediaItems,
    selectedIds: mediaSelectedIds,
    selectionResetVersion: mediaSelectionResetVersion,
    refresh: refreshMedia,
    setSelection: setMediaSelection,
    clearSelection: clearMediaSelection,
    deleteItem: deleteMediaItem,
    loadSelectedIntoOmnibox,
    loadItemIntoOmnibox,
    importFiles: importMediaFiles,
  } = useMediaLibraryStore();

  useEffect(() => { void refreshMedia(); }, [refreshMedia]);

  const displayedMedia = useMemo(() => sortLibraryItems(filterLibraryItems(mediaItems, searchOpen ? librarySearch : ''), mediaSort), [mediaItems, mediaSort, searchOpen, librarySearch]);

  const handleMediaSelection = (
    itemId: string,
    event: Pick<React.MouseEvent | React.KeyboardEvent, 'ctrlKey' | 'metaKey' | 'shiftKey'>,
  ) => {
    const result = nextMediaSelection(
      displayedMedia.map(item => item.id),
      mediaSelectedIds,
      itemId,
      mediaSelectionAnchorRef.current,
      { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey },
    );
    mediaSelectionAnchorRef.current = result.anchorId;
    setMediaSelection(result.selectedIds);
  };

  const mediaScrollRef = useRef<HTMLDivElement>(null);
  const hubScrollRef = useRef<HTMLDivElement>(null);
  const [canScrollHubDown, setCanScrollHubDown] = useState(false);
  const [canScrollHubUp, setCanScrollHubUp] = useState(false);
  const updateHubScrollState = useCallback(() => {
    const el = hubScrollRef.current;
    if (!el) return;
    setCanScrollHubDown(el.scrollHeight - el.clientHeight - el.scrollTop > 4);
    setCanScrollHubUp(el.scrollTop > 0);
  }, []);

  useEffect(() => {
    updateHubScrollState();
    const el = hubScrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateHubScrollState);
    observer.observe(el);
    // Content changes and disclosure animations can change overflow without
    // changing the scroller's own size.
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  });

  const hubSelectionRef = useRef<HTMLDivElement>(null);
  const [canScrollMediaDown, setCanScrollMediaDown] = useState(false);
  const [canScrollMediaUp, setCanScrollMediaUp] = useState(false);

  const updateMediaScrollState = useCallback(() => {
    const el = mediaScrollRef.current;
    if (!el) return;
    const hasOverflow = el.scrollHeight > el.clientHeight + 1;
    const canDown = hasOverflow && el.scrollTop + el.clientHeight < el.scrollHeight - 4;
    const canUp = hasOverflow && el.scrollTop > 4;
    setCanScrollMediaDown(prev => prev !== canDown ? canDown : prev);
    setCanScrollMediaUp(prev => prev !== canUp ? canUp : prev);
  }, []);

  useEffect(() => {
    updateMediaScrollState();
    const el = mediaScrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => updateMediaScrollState());
    observer.observe(el);
    return () => observer.disconnect();
  }, [updateMediaScrollState, displayedMedia.length, mediaViewMode, showMediaLibrary, searchOpen, searchScope]);

  const mediaFadeClass = canScrollMediaUp && canScrollMediaDown
    ? 'has-fade-both'
    : canScrollMediaDown
      ? 'has-fade-bottom'
      : canScrollMediaUp
        ? 'has-fade-top'
        : '';

  const suppressMediaClickRef = useRef(false);
  const [marquee, setMarquee] = useState<SelectionBox | null>(null);
  const mediaGesture = useMemo(() => createMediaSelectionGesture({
    getSurface: () => searchOpen ? searchDialogRef.current?.querySelector<HTMLDivElement>('.library-search-media') ?? null : hubSelectionRef.current,
    getScrollSurface: () => searchOpen ? searchDialogRef.current?.querySelector<HTMLDivElement>('.library-search-results') ?? null : mediaScrollRef.current,
    getSelectedIds: () => useMediaLibraryStore.getState().selectedIds,
    setSelection: setMediaSelection,
    setBox: setMarquee,
    setAnchor: id => { mediaSelectionAnchorRef.current = id; },
  }), [setMediaSelection, searchOpen]);
  useEffect(() => () => mediaGesture.dispose(), [mediaGesture, mediaViewMode, showMediaLibrary, searchScope]);
  useEffect(() => {
    mediaGesture.cancel();
    suppressMediaClickRef.current = false;
  }, [mediaGesture, mediaSelectionResetVersion]);



  const [toast, setToast] = useState<{ message: string; actionLabel?: string; onAction?: () => void } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = (message: string, actionLabel?: string, onAction?: () => void) => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    setToast({ message, actionLabel, onAction });
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3800);
  };

  useEffect(() => { void refresh(projectFolder); }, [projectFolder, refresh]);
  useEffect(() => { void checkAutosaveRecovery(); }, [checkAutosaveRecovery]);
  useEffect(() => {
    const onFocus = () => { void refresh(projectFolder); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [projectFolder, refresh]);
  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (!(event.target as Element).closest('.project-actions, .project-options')) {
        setMenu(null);
        setMediaMenu(null);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenu(null);
        setMediaMenu(null);
        if (!busy) setAction(null);
      }
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', escape);
    };
  }, [busy]);
  const applyAction = async () => {
    if (!action || busy) return;
    setBusy(true);
    try {
      const current = useProjectStore.getState();
      if (current.isSaving) throw new Error('Wait for the project to finish saving.');
      const openSession = sessionForPath(action.project.path);
      if (openSession && openSession.status !== 'idle') throw new Error('Wait for this project’s generation to finish before renaming or deleting it.');
      if (action.kind === 'rename') {
        const updated = await renameProject(action.project, name);
        if (openSession) {
          openSession.project.setState({ projectFilePath: updated.path });
          openSession.project.getState().setProjectName(updated.name);
        } else if (current.projectFilePath.toLowerCase() === action.project.path.toLowerCase()) {
          useProjectStore.setState({ projectFilePath: updated.path });
          current.setProjectName(updated.name);
        }
      } else {
        const deletedProject = action.project;
        const trashPath = await deleteProject(deletedProject);
        if (deletedProject.kind === 'group' && resolveGroupId(deletedProject) === drilledGroupId) {
          setDrilledGroupId(null);
        }
        if (current.projectFilePath.toLowerCase() === deletedProject.path.toLowerCase()) window.dispatchEvent(new Event('genie:project-deleted'));
        else if (openSession) openSession.project.setState({ projectFilePath: '', isDirty: true });
        showToast(`Moved "${deletedProject.name}" to Recently Deleted`, 'Undo', async () => {
          try {
            const restored = await restoreTrash({
              id: trashPath.toLowerCase(),
              path: trashPath,
              name: deletedProject.name,
              rawName: deletedProject.name,
              deletedAt: Date.now(),
              size: 0,
            });
            showToast(`Restored "${restored.name}"`);
          } catch {
            showToast('Failed to restore project');
          }
        });
      }
      setAction(null);
    } catch (error) { showToast(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  const actions = (project: ProjectItem, isGrid = false) => <div className={`project-actions ${isGrid ? 'is-grid-actions' : ''} ${menu === project.id ? 'is-open' : ''}`} onClick={event => event.stopPropagation()} onKeyDown={event => { if (event.key !== 'Tab') event.stopPropagation(); }}>
    <button type="button" className={`project-more ${isGrid ? 'is-kebab' : ''}`} aria-label={`Options for ${project.name}`} aria-expanded={menu === project.id}
      onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        setMenuPosition({ top: Math.min(rect.bottom + 3, window.innerHeight - 95), left: Math.max(8, rect.right - 166) });
        setMenu(menu === project.id ? null : project.id);
      }}>
      {isGrid ? (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="12" cy="5" r="2.2" />
          <circle cx="12" cy="12" r="2.2" />
          <circle cx="12" cy="19" r="2.2" />
        </svg>
      ) : (
        '⋯'
      )}
    </button>
    {menu === project.id && createPortal(<div className="project-options" role="menu" style={{ position: 'fixed', ...menuPosition, right: 'auto', zIndex: 12000 }}>
      {(['rename', 'delete'] as const).map(kind => <button type="button" role="menuitem" key={kind} onClick={() => {
        setMenu(null); setName(project.name); setAction({ kind, project });
      }}>{kind === 'rename' ? 'Rename project' : 'Delete project'}</button>)}
    </div>, document.body)}
  </div>;

  const openMediaMenu = (item: MediaItem, x: number, y: number, origin: HTMLElement) => {
    mediaMenuOrigin.current = origin;
    setMenu(null);
    setMediaMenuPosition({ left: Math.max(8, Math.min(x, window.innerWidth - 216)), top: Math.max(8, Math.min(y, window.innerHeight - (documentDockEnabled ? 132 : 96))) });
    setMediaMenu(item.id);
  };
  useEffect(() => {
    if (mediaMenu) mediaMenuElement.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, [mediaMenu]);

  const mediaActions = (item: MediaItem, isGrid = false) => (
    <div
      className={`project-actions ${isGrid ? 'is-grid-actions' : ''} ${mediaMenu === item.id ? 'is-open' : ''}`}
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => { if (event.key !== 'Tab') event.stopPropagation(); }}
    >
      <button
        type="button"
        className={`project-more ${isGrid ? 'is-kebab' : ''}`}
        aria-haspopup="menu"
        aria-label={`Options for ${item.name}`}
        aria-expanded={mediaMenu === item.id}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          if (mediaMenu === item.id) setMediaMenu(null);
          else openMediaMenu(item, rect.right - 210, rect.bottom + 3, event.currentTarget);
        }}
      >
        {isGrid ? (
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="12" cy="5" r="2.2" />
            <circle cx="12" cy="12" r="2.2" />
            <circle cx="12" cy="19" r="2.2" />
          </svg>
        ) : (
          '⋯'
        )}
      </button>
      {mediaMenu === item.id && createPortal(
        <div ref={mediaMenuElement} className="project-options" role="menu" aria-label={`Options for ${item.name}`} style={{ position: 'fixed', ...mediaMenuPosition, width: 200, maxWidth: 'calc(100vw - 16px)', maxHeight: 'calc(100vh - 16px)', overflowY: 'auto', right: 'auto', zIndex: 12000 }} onKeyDown={event => {
          const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === 'ArrowDown' ? (index + 1) % buttons.length : event.key === 'ArrowUp' ? (index - 1 + buttons.length) % buttons.length : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : -1;
          if (next >= 0) { event.preventDefault(); event.stopPropagation(); buttons[next]?.focus(); }
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setMediaMenu(null); mediaMenuOrigin.current?.focus(); }
        }}>
          {documentDockEnabled && <button type="button" role="menuitem" onClick={() => { setMediaMenu(null); setSearchOpen(false); void openDocument(mediaDocument(item)); }}>Preview</button>}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMediaMenu(null);
              void loadItemIntoOmnibox(item)
                .then(() => showToast(`Loaded "${item.name}" into Omnibox`))
                .catch((error) => showToast(error instanceof Error ? error.message : String(error)));
            }}
          >
            Stage in Omnibox
          </button>
          <button
            type="button"
            role="menuitem"
            style={{ color: '#F87171' }}
            onClick={() => {
              setMediaMenu(null);
              void deleteMediaItem(item.name)
                .then(() => showToast(`Removed "${item.name}" from library`))
                .catch(error => showToast(error instanceof Error ? error.message : String(error)));
            }}
          >
            Delete from library
          </button>
        </div>,
        document.body
      )}
    </div>
  );

  useEffect(() => {
    if (!libraryError) return;
    const retry = window.setInterval(() => { void refresh(projectFolder); }, 5000);
    return () => window.clearInterval(retry);
  }, [libraryError, projectFolder, refresh]);

  // Filter and sort projects
  const projectQuery = searchOpen ? librarySearch : searchQuery;
  const displayedProjects = useMemo(() => sortLibraryItems(filterLibraryItems(projectEntries(projects, sessions), projectQuery), sortOption), [projects, sessions, projectQuery, sortOption]);

  const handleNewProjectClick = () => {
    if (onStartNew) {
      onStartNew();
      return;
    }
    const project = useProjectStore.getState();
    const doNew = () => {
      project.clearProjectSession();
    };
    void project.requestAction('Start a new project?', doNew);
  };

  const activePollingGroupIds = useMemo(() => {
    const visibleIds = viewMode === 'grid'
      ? (drilledGroupId ? [drilledGroupId] : [])
      : Object.keys(expandedGroups).filter(id => expandedGroups[id]);
    return visibleIds.filter(id => isGroupActiveStatus(groupEntries[id]?.group?.status));
  }, [viewMode, drilledGroupId, expandedGroups, groupEntries]);

  useEffect(() => {
    if (activePollingGroupIds.length === 0) return;
    const timer = window.setInterval(() => {
      activePollingGroupIds.forEach(id => { void fetchGroupDetails(id, true); });
    }, 2500);
    return () => window.clearInterval(timer);
  }, [activePollingGroupIds, fetchGroupDetails]);

  const handleViewModeChange = (nextMode: 'list' | 'grid') => {
    if (nextMode === 'list' && drilledGroupId) {
      setExpandedGroups(prev => ({ ...prev, [drilledGroupId]: true }));
      setDrilledGroupId(null);
    }
    setViewMode(nextMode);
  };

  const handleGroupChildClick = (groupId: string, group: SidebarBatchGroup | undefined, item: BatchItem) => {
    const project = projects.find(project => resolveGroupId(project) === groupId);
    if (project) useProjectLibraryStore.getState().touch(project.path);
    setSearchOpen(false);
    setActiveGroupItemId(item.id);
    const projectPath = resolveGroupChildProjectPath(group, item);
    window.dispatchEvent(new CustomEvent('genie:open-group-item', {
      detail: {
        groupId,
        itemId: item.id,
        projectPath,
        status: item.status,
        phase: item.phase,
      },
    }));
  };

  const isGroupChildActive = (group: SidebarBatchGroup | undefined, item: BatchItem) => {
    const childPath = resolveGroupChildProjectPath(group, item);
    if (childPath && activePath) {
      return normalizePathForCompare(childPath) === normalizePathForCompare(activePath);
    }
    return !childPath && activeGroupItemId === item.id;
  };

  const renderGroupChildStatus = (item: BatchItem, mode: 'list' | 'grid') => {
    const status = (item.status || '').toUpperCase();
    if (status === 'RUNNING') {
      return mode === 'grid'
        ? <span className="folder-status-badge is-generating"><span className="project-generation-spinner" role="status" aria-label="Generating" /></span>
        : <span className="project-generation-spinner" role="status" aria-label="Generating" />;
    }
    if (status === 'QUEUED') {
      return mode === 'grid'
        ? <span className="folder-status-badge is-queued">Queued</span>
        : <span className="project-group-status is-queued">Queued</span>;
    }
    if (status === 'CONCEPT_READY') {
      return mode === 'grid'
        ? <span className="folder-status-badge is-ready">2D</span>
        : <span className="project-group-status is-ready">2D</span>;
    }
    if (status === 'FAILED') {
      return mode === 'grid'
        ? <span className="folder-status-badge is-failed">Failed</span>
        : <span className="project-group-status is-failed">Failed</span>;
    }
    return null;
  };

  const handleProjectClick = (project: ProjectItem) => {
    useProjectLibraryStore.getState().touch(project.path);
    if (project.kind === 'group') {
      const groupId = resolveGroupId(project);
      if (!groupId) return;
      if (viewMode === 'grid') {
        setDrilledGroupId(groupId);
        void fetchGroupDetails(groupId);
      } else {
        const nextOpen = !expandedGroups[groupId];
        setExpandedGroups(prev => ({ ...prev, [groupId]: nextOpen }));
        if (nextOpen) void fetchGroupDetails(groupId);
      }
      return;
    }
    setSearchOpen(false);
    setActiveGroupItemId(null);
    const session = sessionForPath(project.path);
    if (session) { selectSession(session.id); return; }
    if (activePath.toLowerCase() === project.path.toLowerCase()) return;
    window.dispatchEvent(new CustomEvent('genie:open-saved-project', { detail: project.path }));
    onSelectProject?.(project.name);
  };

  const formatCleanName = (name: string) => {
    return name.replace(/_/g, ' ');
  };

  const drilledGroupProject = useMemo(
    () => (drilledGroupId ? projects.find(p => p.kind === 'group' && resolveGroupId(p) === drilledGroupId) : undefined),
    [drilledGroupId, projects],
  );
  const drilledGroupEntry = drilledGroupId ? groupEntries[drilledGroupId] : undefined;
  const drilledGroupItems = useMemo(() => {
    const items = drilledGroupEntry?.group?.items ?? [];
    const needle = projectQuery.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item, index) => formatGroupChildLabel(item, index).toLowerCase().includes(needle));
  }, [drilledGroupEntry, projectQuery]);

  const hasStandaloneUnsavedProject = sessions.length === 0 && !activePath && meshVersionsCount > 0 && !projectQuery;
  const hasVisibleProjects = hasStandaloneUnsavedProject || displayedProjects.length > 0;
  const projectControls = <LibraryViewControls label="Projects" sort={sortOption} onSort={setSortOption} view={viewMode} onView={handleViewModeChange} expanded={searchOpen} onExpand={() => searchOpen ? closeSearch() : openSearch('projects')} expandRef={expandProjectsButtonRef} />;
  const mediaControls = <LibraryViewControls label="Media Library" sort={mediaSort} onSort={setMediaSort} view={mediaViewMode} onView={setMediaViewMode} expanded={searchOpen} onExpand={() => searchOpen ? closeSearch() : openSearch('media')} expandRef={expandMediaButtonRef} />;
  const projectsPanel = <>
      {recoveredSession && !showRecentlyDeleted && (
        <div
          style={{
            margin: '0 0 10px 0',
            padding: '8px 10px',
            background: 'rgba(30, 58, 138, 0.25)',
            border: '1px solid rgba(59, 130, 246, 0.4)',
            borderRadius: 7,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 11, fontWeight: 600, color: '#93C5FD' }}>Unsaved session found</span>
            <button
              type="button"
              onClick={() => void discardAutosavedSession()}
              style={{ background: 'none', border: 'none', color: '#64748B', cursor: 'pointer', padding: 0 }}
              title="Dismiss recovery"
            >
              ✕
            </button>
          </div>
          <div style={{ fontSize: 11, color: '#CBD5E1', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {recoveredSession.name} · {new Date(recoveredSession.modifiedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              onClick={() => void restoreAutosavedSession()}
              style={{
                flex: 1,
                padding: '4px 6px',
                fontSize: 11,
                fontWeight: 600,
                color: '#FFFFFF',
                background: '#2563EB',
                border: 'none',
                borderRadius: 5,
                cursor: 'pointer',
              }}
            >
              Restore
            </button>
            <button
              type="button"
              onClick={() => void discardAutosavedSession()}
              style={{
                padding: '4px 6px',
                fontSize: 11,
                color: '#94A3B8',
                background: 'rgba(255, 255, 255, 0.06)',
                border: 'none',
                borderRadius: 5,
                cursor: 'pointer',
              }}
            >
              Discard
            </button>
          </div>
        </div>
      )}

      {libraryError && <div role="status" style={{ fontSize: 11, padding: '4px 6px', color: '#F87171' }}>{libraryError}</div>}
      {action && <div className="project-action-dialog" role="dialog" aria-label={action.kind === 'rename' ? 'Rename project' : 'Delete project'}>
        <strong>{action.kind === 'rename' ? 'Rename project' : `Delete “${action.project.name}”?`}</strong>
        {action.kind === 'rename' ? <input autoFocus aria-label="Project name" value={name} maxLength={120} onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') void applyAction(); }} />
          : <p>The saved file moves to .trash in its project folder. You can restore it from there.{activePath.toLowerCase() === action.project.path.toLowerCase() ? ' This closes the current project and discards unsaved edits.' : ''}</p>}
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" disabled={busy} onClick={() => setAction(null)}>Cancel</button>
          <button type="button" disabled={busy || (action.kind === 'rename' && !name.trim())} onClick={applyAction}>{busy ? 'Working…' : action.kind === 'rename' ? 'Rename' : 'Move to trash'}</button>
        </div>
      </div>}
        {!hasVisibleProjects ? (
          projectQuery ? (
            <div className="drawer-empty-search">No projects found</div>
          ) : searchOpen ? (
            <div className="drawer-empty-search">No projects yet</div>
          ) : (
            <div className="projects-empty-state">
              <span className="projects-empty-label">No projects yet</span>
              <button
                type="button"
                className="projects-empty-cta liquid-glass-btn-primary"
                onClick={() => {
                  setExpandedSection(null);
                  handleNewProjectClick();
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
                <span>New project</span>
              </button>
            </div>
          )
        ) : viewMode === 'list' ? (
          /* ── List View (Default ChatGPT Style) ── */
          <div className="project-list-container">
            {/* Active in-memory unsaved project item */}
            {hasStandaloneUnsavedProject && (
              <div
                className="project-list-row is-active"
                onClick={() => { setSearchOpen(false); onSelectProject?.(activeProjectName || 'Untitled project'); }}
                onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSearchOpen(false); onSelectProject?.(activeProjectName || 'Untitled project'); } }}
                title="Current active unsaved project"
                role="button"
                tabIndex={0}
                style={{ marginBottom: 4 }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                  <ProjectNameTicker name={activeProjectName || 'Untitled project'} />
                  <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 4, background: 'rgba(59, 130, 246, 0.2)', color: '#60A5FA', border: '1px solid rgba(59, 130, 246, 0.3)', fontWeight: 600, flexShrink: 0 }}>
                    Unsaved
                  </span>
                </div>
              </div>
            )}
            {displayedProjects.map(project => {
              const session = project.session;
              if (session) {
              const displayName = session.project.getState().projectName || 'Untitled project';
              return (
                <button type="button" key={session.id}
                  className={`project-list-row project-session-row${session.id === activeSessionId ? ' is-active' : ''}`}
                  onClick={() => { setSearchOpen(false); selectSession(session.id); }} title={displayName}>
                  <ProjectNameTicker name={displayName} />{activity(session)}
                  {session.status === 'idle' && <span className="project-session-unsaved">Unsaved</span>}
                </button>
              );
              }
              const cleanName = formatCleanName(project.name);
              if (project.kind === 'group') {
                const groupId = resolveGroupId(project);
                const isExpanded = Boolean(groupId && expandedGroups[groupId]);
                const entry = groupId ? groupEntries[groupId] : undefined;
                const count = resolveGroupItemCount(project, entry?.group);
                const items = entry?.group?.items ?? [];
                const folderActive = Boolean(groupId && items.some(item => isGroupChildActive(entry?.group, item)));
                return (
                  <div key={project.id} className="project-folder-group">
                    <div
                      onClick={() => handleProjectClick(project)}
                      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); handleProjectClick(project); } }}
                      className={`project-list-row project-folder-row${isExpanded ? ' is-expanded' : ''}${folderActive ? ' has-active-child' : ''}`}
                      title={cleanName}
                      role="button"
                      tabIndex={0}
                      aria-expanded={isExpanded}
                    >
                      <GroupFolderGlyph size={15} open={isExpanded} />
                      <ProjectNameTicker name={cleanName} />
                      {count !== null && <span className="sidebar-section-count">{count}</span>}
                      {actions(project)}
                      {isGroupActiveStatus(entry?.group?.status) && (
                        <span className="project-generation-spinner" role="status" aria-label="Generating" />
                      )}
                    </div>
                    {isExpanded && groupId && (
                      <div className="project-folder-children" role="group" aria-label={`${cleanName} items`}>
                        {entry?.loading && !items.length ? (
                          <div className="project-folder-children-status">Loading items…</div>
                        ) : entry?.error && !items.length ? (
                          <div className="project-folder-children-status is-error">
                            <span>{entry.error}</span>
                            <button type="button" className="project-folder-retry-btn" onClick={() => void fetchGroupDetails(groupId)}>Retry</button>
                          </div>
                        ) : items.length === 0 ? (
                          <div className="project-folder-children-status">No items yet</div>
                        ) : (
                          items.map((item, index) => {
                            const label = formatGroupChildLabel(item, index);
                            const childActive = isGroupChildActive(entry?.group, item);
                            return (
                              <button
                                type="button"
                                key={item.id}
                                className={`project-list-row project-group-child-row${childActive ? ' is-active' : ''}`}
                                onClick={() => handleGroupChildClick(groupId, entry?.group, item)}
                                title={label}
                              >
                                <GroupChildListThumb groupId={groupId} item={item} index={index} label={label} />
                                <ProjectNameTicker name={label} />
                                {renderGroupChildStatus(item, 'list')}
                              </button>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>
                );
              }
              const isActive = activePath.toLowerCase() === project.path.toLowerCase();
              return (
                <div
                  key={project.id}
                  onClick={() => handleProjectClick(project)}
                  onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); handleProjectClick(project); } }}
                  className={`project-list-row ${isActive ? 'is-active' : ''}`}
                  title={cleanName}
                  role="button"
                  tabIndex={0}
                >
                  <ProjectNameTicker name={cleanName} />{actions(project)}{activity(sessionForPath(project.path))}
                </div>
              );
            })}
          </div>
        ) : drilledGroupProject && drilledGroupId ? (
          /* ── Drilled-In Group Folder Grid View ── */
          <div className="project-folder-drill-view">
            <div className="project-folder-drill-header">
              <button
                type="button"
                className="project-folder-back-btn"
                onClick={() => setDrilledGroupId(null)}
                aria-label="Back to Projects"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="15 18 9 12 15 6" />
                </svg>
                <span>Projects</span>
              </button>
              <div className="project-folder-drill-title" title={formatCleanName(drilledGroupProject.name)}>
                <GroupFolderGlyph size={14} open />
                <span className="project-folder-drill-name">{formatCleanName(drilledGroupProject.name)}</span>
                {resolveGroupItemCount(drilledGroupProject, drilledGroupEntry?.group) !== null && (
                  <span className="sidebar-section-count">{resolveGroupItemCount(drilledGroupProject, drilledGroupEntry?.group)}</span>
                )}
              </div>
            </div>
            {drilledGroupEntry?.loading && drilledGroupItems.length === 0 ? (
              <div className="drawer-empty-search">Loading items…</div>
            ) : drilledGroupEntry?.error && drilledGroupItems.length === 0 ? (
              <div className="drawer-empty-search">
                <div>{drilledGroupEntry.error}</div>
                <button type="button" className="project-folder-retry-btn" onClick={() => void fetchGroupDetails(drilledGroupId)}>Retry</button>
              </div>
            ) : drilledGroupItems.length === 0 ? (
              <div className="drawer-empty-search">{projectQuery ? 'No items match search' : 'No items in this folder'}</div>
            ) : (
              <div className="project-grid-container project-group-children-grid">
                {drilledGroupItems.map((item, index) => {
                  const label = formatGroupChildLabel(item, index);
                  const childActive = isGroupChildActive(drilledGroupEntry?.group, item);
                  return (
                    <button
                      type="button"
                      key={item.id}
                      onClick={() => handleGroupChildClick(drilledGroupId, drilledGroupEntry?.group, item)}
                      className={`project-grid-tile project-session-tile project-group-child-tile${childActive ? ' is-active' : ''}`}
                      title={label}
                    >
                      <div className="project-child-card-frame">
                        <div className="folder-body is-child-card">
                          <span className="folder-index-badge" aria-hidden="true">{index + 1}</span>
                          <GroupChildGridThumb groupId={drilledGroupId} item={item} label={label} />
                          {renderGroupChildStatus(item, 'grid')}
                        </div>
                      </div>
                      <div className="project-grid-title">{label}</div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          /* ── Grid View (2-Column Futuristic Outline Folder Tiles) ── */
          <div className="project-grid-container">
            {hasStandaloneUnsavedProject && (
              <button
                type="button"
                onClick={() => { setSearchOpen(false); onSelectProject?.(activeProjectName || 'Untitled project'); }}
                className="project-grid-tile project-session-tile is-unsaved is-active"
                title={`${activeProjectName || 'Untitled project'} (Unsaved)`}
              >
                <div className="futuristic-folder-container">
                  <div className="folder-tab" />
                  <div className="folder-body">
                    <StandaloneUnsavedFolderSubject name={activeProjectName || 'Untitled project'} />
                    <span className="folder-status-badge is-unsaved">Unsaved</span>
                  </div>
                </div>
                <div className="project-grid-title">{activeProjectName || 'Untitled project'}</div>
              </button>
            )}
            {displayedProjects.map(project => {
              const session = project.session;
              if (session) {
              const document = session.project.getState();
              const displayName = document.projectName || 'Untitled project';
              const isActive = session.id === activeSessionId;
              const preview = resolveLiveProjectPreview(document, session.workspace);
              const statusBadge = session.status === 'running'
                ? <span className="folder-status-badge is-generating"><span className="project-generation-spinner" role="status" aria-label="Generating" /></span>
                : session.status === 'queued'
                  ? <span className="folder-status-badge is-queued">On hold</span>
                  : <span className="folder-status-badge is-unsaved">Unsaved</span>;
              return (
                <button
                  type="button"
                  key={session.id}
                  onClick={() => { setSearchOpen(false); selectSession(session.id); }}
                  className={`project-grid-tile project-session-tile is-unsaved${isActive ? ' is-active' : ''}`}
                  title={session.status === 'idle' ? `${displayName} (Unsaved)` : displayName}
                >
                  <div className="futuristic-folder-container">
                    <div className="folder-tab" />
                    <div className="folder-body">
                      <LiveFolderSubject name={displayName} url={preview.url} blob={preview.blob} />
                      {statusBadge}
                    </div>
                  </div>
                  <div className="project-grid-title">{displayName}</div>
                </button>
              );
              }
              const cleanName = formatCleanName(project.name);
              const isGroup = project.kind === 'group';
              const groupId = isGroup ? resolveGroupId(project) : null;
              const groupEntry = groupId ? groupEntries[groupId] : undefined;
              const groupCount = isGroup ? resolveGroupItemCount(project, groupEntry?.group) : null;
              const isActive = !isGroup && activePath.toLowerCase() === project.path.toLowerCase();
              return (
                <div
                  key={project.id}
                  onClick={() => handleProjectClick(project)}
                  onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); handleProjectClick(project); } }}
                  className={`project-grid-tile${isGroup ? ' project-group-tile' : ''}${isActive ? ' is-active' : ''}`}
                  title={isGroup && groupCount !== null ? `${cleanName} (${groupCount})` : cleanName}
                  role="button"
                  tabIndex={0}
                >
                  {actions(project, true)}
                  <div className="futuristic-folder-container">
                    {/* Outline Folder Tab */}
                    <div className="folder-tab" />

                    {/* Outline Folder Body Framing the 2D Thumbnail */}
                    <div className="folder-body">
                      <FolderSubject project={project} />
                      {isGroup && groupCount !== null && (
                        <span className="folder-status-badge is-count" aria-label={`${groupCount} items`}>{groupCount}</span>
                      )}
                    </div>
                  </div>

                  {/* Clean Project Name Underneath */}
                  <div className="project-grid-title">{cleanName}{!isGroup && activity(sessionForPath(project.path))}</div>
                </div>
              );
            })}
          </div>
        )}
  </>;

  const mediaFileInput = <input ref={mediaFileInputRef} type="file" multiple accept=".png,.jpg,.jpeg,.webp" hidden
              onChange={async (event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = '';
                if (!files.length) return;
                try {
                  await importMediaFiles(files);
                  showToast(`Imported ${files.length} images to library`);
                } catch (error) { showToast(error instanceof Error ? error.message : String(error)); }
              }} />;
  const mediaImportControls = <>
            {mediaFileInput}
            <button ref={mediaImportButtonRef} type="button" onClick={() => mediaFileInputRef.current?.click()}>+ Import images</button>
  </>;

  const mediaToolbar = <div className="media-toolbar">
            <div className="media-selection-slot">
            {mediaSelectedIds.length > 0 && (
              <div className="sidebar-media-selection">
                <span role="status">{mediaSelectedIds.length} selected</span>
                <button type="button" className="media-selection-clear"
                  onClick={() => {
                    mediaGesture.cancel();
                    clearMediaSelection();
                    // Clear leaves the DOM along with the selection row.
                    const target = searchOpen
                      ? searchDialogRef.current?.querySelector<HTMLInputElement>('[role="searchbox"]')
                      : mediaImportButtonRef.current;
                    target?.focus({ preventScroll: true });
                  }}>
                  Clear
                </button>
                <button
                  type="button"
                  title="Stage in Omnibox"
                  aria-label="Stage in Omnibox"
                  className="media-selection-stage"
                  onClick={() => {
                    void loadSelectedIntoOmnibox()
                      .then(count => { setSearchOpen(false); showToast(`Loaded ${count} photo${count === 1 ? '' : 's'} into Omnibox`); })
                      .catch(error => showToast(error instanceof Error ? error.message : String(error)));
                  }}
                >
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="5" y1="12" x2="19" y2="12" />
                    <polyline points="12 5 19 12 12 19" />
                  </svg>
                </button>
              </div>
            )}
            </div>
          {!searchOpen && <div className="sidebar-submenu-toolbar">{mediaImportControls}{mediaControls}</div>}
            </div>;
  const mediaPanel = <>
            {searchOpen && mediaFileInput}
            <div
              ref={mediaScrollRef}
              className={`sidebar-submenu-scroll-area media-selection-surface ${searchOpen && mediaViewMode === 'grid' ? 'library-media-grid' : ''} ${mediaSelectedIds.length ? 'has-media-selection' : ''} ${mediaFadeClass}`.trim()}
              onScroll={updateMediaScrollState}
            >
              {searchOpen && <button type="button" className={`library-media-import ${mediaViewMode === 'grid' ? 'sidebar-media-grid-tile' : 'sidebar-media-row'}`} aria-label="Import images" title="Import images" onClick={() => mediaFileInputRef.current?.click()}>
                <span className={mediaViewMode === 'grid' ? 'sidebar-media-grid-thumb' : 'sidebar-media-thumbnail'}>
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
                </span>
                <span className={mediaViewMode === 'grid' ? 'sidebar-media-grid-title' : 'sidebar-media-name'}>Import images</span>
              </button>}
              {mediaItems.length === 0 ? (
                <div className="drawer-empty-search" style={{ lineHeight: 1.5 }}>
                  Media library is empty<br />
                  <span style={{ fontSize: 11, color: '#64748B' }}>
                    Sent phone photos and imported files stay here automatically.
                  </span>
                </div>
              ) : displayedMedia.length === 0 ? (
                <div className="drawer-empty-search" role="status">No images found</div>
              ) : mediaViewMode === 'list' ? (
              <div
                role="listbox"
                aria-label="Library images"
                aria-multiselectable="true"
                className="project-list-container"
              >
                {displayedMedia.map((item) => {
                  const isSelected = mediaSelectedIds.includes(item.id);
                  return (
                    <div
                      key={item.id}
                      className={`project-list-row sidebar-media-row sidebar-media-item ${isSelected ? 'is-active' : ''}`}
                      role="option"
                      aria-selected={isSelected}
                      tabIndex={0}
                      draggable={isSelected}
                      data-media-id={item.id}
                      onContextMenu={event => { event.preventDefault(); event.stopPropagation(); mediaGesture.cancel(); openMediaMenu(item, event.clientX, event.clientY, event.currentTarget); }}
                      data-allow-drag="true"
                      onClick={(event) => {
                        if (suppressMediaClickRef.current) {
                          suppressMediaClickRef.current = false;
                          return;
                        }
                        handleMediaSelection(item.id, event);
                      }}
                      onDragStart={(event) => {
                        if (mediaGesture.isSelecting()) { event.preventDefault(); event.stopPropagation(); return; }
                        suppressMediaClickRef.current = true;
                        const orderedIds = displayedMedia.map(mediaItem => mediaItem.id);
                        const ids = mediaDragIds(orderedIds, mediaSelectedIds, item.id);
                        event.dataTransfer.effectAllowed = 'copy';
                        event.dataTransfer.setData(MEDIA_LIBRARY_DRAG_TYPE, JSON.stringify(ids));
                        event.dataTransfer.setData('text/plain', ids.length === 1 ? item.name : `${ids.length} Genie 3D images`);
                      }}
                      onDragEnd={() => { suppressMediaClickRef.current = false; }}
                      onKeyDown={(event) => {
                        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                          event.preventDefault(); event.stopPropagation();
                          const rect = event.currentTarget.getBoundingClientRect();
                          openMediaMenu(item, rect.left + 12, rect.bottom, event.currentTarget);
                          return;
                        }
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          handleMediaSelection(item.id, { ...event, ctrlKey: !event.shiftKey, metaKey: false });
                        }
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        void loadItemIntoOmnibox(item)
                          .then(() => showToast(`Loaded "${item.name}" into Omnibox`))
                          .catch(error => showToast(error instanceof Error ? error.message : String(error)));
                      }}
                      title={item.name}
                    >
                      <span role="checkbox" tabIndex={0} aria-checked={isSelected} aria-label={`Select ${item.name}`} className={`media-check ${isSelected ? 'is-checked' : ''}`}
                        draggable={false}
                        onDragStart={event => { event.preventDefault(); event.stopPropagation(); }}
                        onClick={event => { event.stopPropagation(); handleMediaSelection(item.id, { ctrlKey: true, metaKey: false, shiftKey: false }); }}
                        onDoubleClick={event => event.stopPropagation()}
                        onKeyDown={event => { event.stopPropagation(); if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); handleMediaSelection(item.id, { ctrlKey: true, metaKey: false, shiftKey: false }); } }}>
                        {isSelected && <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="m5 12 4 4L19 6" /></svg>}
                      </span>
                      <div className="sidebar-media-thumbnail">
                        <img
                          src={item.url}
                          alt={item.name}
                          crossOrigin="anonymous"
                          loading="lazy"
                          draggable={false}
                        />
                      </div>

                      <div className="sidebar-media-info">
                        <span className="sidebar-media-name">{item.name}</span>
                        <span className="sidebar-media-meta">
                          {(item.size / 1024).toFixed(0)} KB
                        </span>
                      </div>

                      {mediaActions(item, false)}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div
                role="listbox"
                aria-label="Library images"
                aria-multiselectable="true"
                className="sidebar-media-grid"
              >
                {displayedMedia.map((item) => {
                  const isSelected = mediaSelectedIds.includes(item.id);
                  return (
                    <div
                      key={item.id}
                      className={`sidebar-media-grid-tile sidebar-media-item ${isSelected ? 'is-active' : ''}`}
                      role="option"
                      aria-selected={isSelected}
                      tabIndex={0}
                      draggable={isSelected}
                      data-media-id={item.id}
                      onContextMenu={event => { event.preventDefault(); event.stopPropagation(); mediaGesture.cancel(); openMediaMenu(item, event.clientX, event.clientY, event.currentTarget); }}
                      data-allow-drag="true"
                      onClick={(event) => {
                        if (suppressMediaClickRef.current) {
                          suppressMediaClickRef.current = false;
                          return;
                        }
                        handleMediaSelection(item.id, event);
                      }}
                      onDragStart={(event) => {
                        if (mediaGesture.isSelecting()) { event.preventDefault(); event.stopPropagation(); return; }
                        suppressMediaClickRef.current = true;
                        const orderedIds = displayedMedia.map(mediaItem => mediaItem.id);
                        const ids = mediaDragIds(orderedIds, mediaSelectedIds, item.id);
                        event.dataTransfer.effectAllowed = 'copy';
                        event.dataTransfer.setData(MEDIA_LIBRARY_DRAG_TYPE, JSON.stringify(ids));
                        event.dataTransfer.setData('text/plain', ids.length === 1 ? item.name : `${ids.length} Genie 3D images`);
                      }}
                      onDragEnd={() => { suppressMediaClickRef.current = false; }}
                      onKeyDown={(event) => {
                        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                          event.preventDefault(); event.stopPropagation();
                          const rect = event.currentTarget.getBoundingClientRect();
                          openMediaMenu(item, rect.left + 12, rect.bottom, event.currentTarget);
                          return;
                        }
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          handleMediaSelection(item.id, { ...event, ctrlKey: !event.shiftKey, metaKey: false });
                        }
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        void loadItemIntoOmnibox(item)
                          .then(() => showToast(`Loaded "${item.name}" into Omnibox`))
                          .catch(error => showToast(error instanceof Error ? error.message : String(error)));
                      }}
                      title={item.name}
                    >
                      <span role="checkbox" tabIndex={0} aria-checked={isSelected} aria-label={`Select ${item.name}`} className={`media-check ${isSelected ? 'is-checked' : ''}`}
                        draggable={false}
                        onDragStart={event => { event.preventDefault(); event.stopPropagation(); }}
                        onClick={event => { event.stopPropagation(); handleMediaSelection(item.id, { ctrlKey: true, metaKey: false, shiftKey: false }); }}
                        onDoubleClick={event => event.stopPropagation()}
                        onKeyDown={event => { event.stopPropagation(); if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); handleMediaSelection(item.id, { ctrlKey: true, metaKey: false, shiftKey: false }); } }}>
                        {isSelected && <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="m5 12 4 4L19 6" /></svg>}
                      </span>
                      {mediaActions(item, true)}
                      <div className="sidebar-media-grid-thumb">
                        <img
                          src={item.url}
                          alt={item.name}
                          crossOrigin="anonymous"
                          loading="lazy"
                          draggable={false}
                        />
                      </div>
                      <div className="sidebar-media-grid-title">{item.name}</div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

  </>;

  return (
    <div
      ref={hubSelectionRef}
      className={`project-hub-content ${showMediaLibrary ? 'has-media-library' : ''} ${isPreview ? 'is-preview' : ''}`}
      onPointerDown={event => { if (showMediaLibrary && !searchOpen) mediaGesture.start(event); }}
      onClickCapture={event => { if (!searchOpen) mediaGesture.consumeClick(event); }}
      onLostPointerCapture={event => { if (event.target === event.currentTarget) mediaGesture.cancel(); }}
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: 'var(--drawer-width, 288px)',
        height: '100%',
        boxSizing: 'border-box',
        padding: '16px 14px',
        overflow: 'hidden',
        userSelect: 'none',
      }}
    >
      {!searchOpen && marquee && <div className="media-marquee" style={marquee} />}
      <div className={`project-hub-actions${canScrollHubUp ? ' is-scrolled' : ''}`}>
      <button
        type="button"
        onClick={() => {
          setExpandedSection(null);
          handleNewProjectClick();
        }}
        className="drawer-new-project-btn liquid-glass-btn-primary"
        title="Start a new project (Ctrl+N)"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{ flexShrink: 0 }}
        >
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
        <span>New project</span>
      </button>
      <button
        ref={searchProjectsButtonRef}
        type="button"
        className="project-hub-icon-btn"
        aria-label="Search media and projects"
        aria-haspopup="dialog"
        aria-expanded={searchOpen}
        title="Search"
        onClick={() => openSearch('all')}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" />
        </svg>
      </button>
      <button
        ref={notificationsButtonRef}
        type="button"
        className="project-hub-icon-btn"
        aria-label="Notifications"
        aria-haspopup="dialog"
        aria-expanded={notificationsOpen}
        title={unreadNotifications > 0 ? `Notifications (${unreadNotifications} unread)` : 'Notifications'}
        onClick={() => setNotificationsOpen(open => !open)}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" />
        </svg>
        {unreadNotifications > 0 && <span className="project-hub-notify-dot" aria-hidden="true" />}
      </button>
      </div>
      <NotificationsPopover
        open={notificationsOpen}
        anchorRef={notificationsButtonRef}
        onClose={() => setNotificationsOpen(false)}
        onOpenScheduled={() => setExpandedSection('scheduled')}
      />

      <div ref={hubScrollRef} onScroll={updateHubScrollState}
        className={`project-hub-scroll-area sidebar-navigation${canScrollHubDown ? ' has-fade-bottom' : ''}`}>
      <button type="button" className="sidebar-section-toggle" aria-expanded={showMediaLibrary}
        aria-controls={`${submenuId}-media`} onClick={() => toggleSection('media')}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
          <path d="M4.5 5v15M10.5 3.5V20M15.5 5l4.5 15" />
        </svg>
        <span className="sidebar-section-label">Media Library</span>
        <span className="sidebar-section-count">{mediaItems.length}</span>
      </button>
      <SidebarFolderContent id={`${submenuId}-media`} open={showMediaLibrary}>
        {!searchOpen && <>{mediaToolbar}{mediaPanel}</>}
      </SidebarFolderContent>
      <button type="button" className="sidebar-section-toggle" aria-expanded={showScheduled}
        aria-controls={`${submenuId}-scheduled`} onClick={() => toggleSection('scheduled')}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
        </svg>
        <span className="sidebar-section-label">Scheduled</span>
        {activeScheduleCount > 0 && <span className="sidebar-section-count">{activeScheduleCount}</span>}
      </button>
      <SidebarFolderContent id={`${submenuId}-scheduled`} open={showScheduled}>
        {!searchOpen && (
          <ScheduledSection
            groups={batchGroups}
            onToast={message => showToast(message)}
          />
        )}
      </SidebarFolderContent>
      <button type="button" className="sidebar-section-toggle" aria-expanded={showRecentlyDeleted}
        aria-controls={`${submenuId}-trash`} onClick={() => toggleSection('trash')}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><polyline points="3 6 5 6 21 6" /><path d="M19 6v14H5V6m3 0V3h8v3" /></svg>
        <span className="sidebar-section-label">Recently deleted</span>
        <span className="sidebar-section-count">{trashCount}</span>
      </button>
      <SidebarFolderContent id={`${submenuId}-trash`} open={showRecentlyDeleted}>
          {trashCount > 0 && <div className="sidebar-submenu-toolbar">
            <button type="button" className="is-destructive" onClick={async () => {
              try {
                await emptyTrash(projectFolder);
                showToast('Emptied Recently Deleted');
              } catch (error) { showToast(error instanceof Error ? error.message : String(error)); }
            }}>Empty recently deleted</button>
          </div>}
          <div className="sidebar-submenu-scroll-area">
            {trashItems.length === 0 ? (
              <div className="drawer-empty-search">Recently deleted is empty</div>
            ) : (
              <div className="project-list-container">
                {trashItems.map((item) => (
                  <div
                    key={item.id}
                    className="project-list-row"
                    style={{ justifyContent: 'space-between', alignItems: 'center' }}
                  >
                    <div style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden', paddingRight: 6, flex: 1, minWidth: 0 }}>
                      <ProjectNameTicker name={item.name} />
                      <span style={{ fontSize: 10, color: '#64748B' }}>
                        {new Date(item.deletedAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={async (e) => {
                        e.stopPropagation();
                        const restored = await restoreTrash(item);
                        showToast(`Restored "${restored.name}"`);
                      }}
                      style={{
                        background: 'rgba(59, 130, 246, 0.15)',
                        border: '1px solid rgba(59, 130, 246, 0.35)',
                        color: '#60A5FA',
                        borderRadius: 5,
                        padding: '3px 8px',
                        fontSize: 11,
                        fontWeight: 600,
                        cursor: 'pointer',
                        flexShrink: 0,
                      }}
                    >
                      Restore
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
      </SidebarFolderContent>
      <div className="projects-header-row">
        <span className="projects-heading">Projects</span>
        {!searchOpen && projectControls}
      </div>
      {!searchOpen && projectsPanel}
      </div>
      <GenerationMiniPlayer groups={batchGroups} onScheduled={() => { setSearchOpen(false); setExpandedSection('scheduled'); }}
        onGroupChange={updateQueueGroup} onInspectGroup={inspectQueueGroup} />
      {searchOpen && <ExpandedLibraryDialog label="Search" onClose={closeSearch} dialogRef={searchDialogRef} returnFocusRef={searchReturnFocusRef}
        headerContent={<LibrarySearchHeader query={librarySearch} onQueryChange={setLibrarySearch} scope={searchScope} onScopeChange={setSearchScope} controls={searchScope === 'projects' ? projectControls : mediaControls} />}>
        {searchScope !== 'projects' && mediaSelectedIds.length > 0 && <div className="library-search-content-toolbar">
          {mediaToolbar}
        </div>}
        <div ref={searchResultsRef} className={`library-search-results ${searchFadeClass}`.trim()} onScroll={updateSearchScrollState}>
          {searchScope !== 'projects' && <div className="library-search-section library-search-media" role="region" aria-label="Media Library results"
            onPointerDown={mediaGesture.start} onClickCapture={mediaGesture.consumeClick}
            onLostPointerCapture={event => { if (event.target === event.currentTarget) mediaGesture.cancel(); }}>
            {searchScope === 'all' && <div className="library-search-section-heading"><h3>Media Library</h3></div>}
            {marquee && <div className="media-marquee" style={marquee} />}
            {mediaPanel}
          </div>}
          {searchScope !== 'media' && <div className="library-search-section library-search-projects" role="region" aria-label="Project results">
            {searchScope === 'all' && <div className="library-search-section-heading"><h3>Projects</h3>{projectControls}</div>}
            {projectsPanel}
          </div>}
        </div>
      </ExpandedLibraryDialog>}
      {/* Floating Toast Notification */}
      {toast && (
        <div
          role="status"
          style={{
            position: 'absolute',
            bottom: 12,
            left: 12,
            right: 12,
            background: 'rgba(15, 23, 42, 0.96)',
            backdropFilter: 'blur(10px)',
            border: '1px solid rgba(59, 130, 246, 0.45)',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.6)',
            borderRadius: 8,
            padding: '8px 12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            zIndex: 1000,
          }}
        >
          <span style={{ fontSize: 12, color: '#F8FAFC', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {toast.message}
          </span>
          {toast.actionLabel && (
            <button
              type="button"
              onClick={() => {
                toast.onAction?.();
                setToast(null);
              }}
              style={{
                background: 'none',
                border: 'none',
                color: '#60A5FA',
                fontWeight: 600,
                fontSize: 12,
                cursor: 'pointer',
                padding: '2px 4px',
                flexShrink: 0,
              }}
            >
              {toast.actionLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
