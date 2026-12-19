import { create } from 'zustand';

export type ViewMode = 'list' | 'grid';
export type SortOption = 'recent' | 'oldest' | 'name-asc' | 'name-desc';
export interface ProjectItem {
  id: string;
  path: string;
  name: string;
  thumbnailUrl?: string;
  thumbnail_url?: string;
  modifiedAt: number;
  createdAt: number;
  lastOpenedAt?: number;
  kind?: 'group';
  groupId?: string;
  group_id?: string;
  itemCount?: number;
  item_count?: number;
}

function parseGroupIdFromPath(path: string): string | undefined {
  const match = /[\\/]Groups[\\/]([^\\/]+)[\\/]group\.genie3d-group\.json$/i.exec(path);
  return match?.[1];
}

function normalizeProjectItem(raw: ProjectItem): ProjectItem {
  const isGroup = raw.kind === 'group' || /group\.genie3d-group\.json$/i.test(raw.path);
  const groupId = raw.groupId || raw.group_id || (isGroup ? parseGroupIdFromPath(raw.path) : undefined);
  const itemCount = typeof raw.itemCount === 'number'
    ? raw.itemCount
    : typeof raw.item_count === 'number'
      ? raw.item_count
      : undefined;
  const thumbnailUrl = raw.thumbnailUrl || raw.thumbnail_url;
  return {
    ...raw,
    ...(isGroup ? { kind: 'group' as const } : {}),
    ...(groupId ? { groupId, group_id: groupId } : {}),
    ...(itemCount !== undefined ? { itemCount, item_count: itemCount } : {}),
    ...(thumbnailUrl ? { thumbnailUrl, thumbnail_url: thumbnailUrl } : {}),
  };
}
export interface TrashItem {
  id: string;
  path: string;
  name: string;
  rawName: string;
  deletedAt: number;
  size: number;
}
const STORAGE_KEY = 'genie3d:project_library_v2';
const API = 'http://127.0.0.1:8765/project/library';
function saved(): ProjectItem[] {
  try {
    const entries = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(entries)
      ? entries
        .filter(p => typeof p.path === 'string' && (p.path.endsWith('.genie3d') || p.path.endsWith('group.genie3d-group.json')))
        .map(normalizeProjectItem)
      : [];
  } catch { return []; }
}
function persist(projects: ProjectItem[]) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(projects)); } catch { /* Files remain authoritative if local storage is full. */ }
  // v1 contains only names and temporary thumbnails, never saved-file identities.
  try { localStorage.removeItem('genie3d:project_library_v1'); } catch {}
}
export async function projectRequest(action: string, fields: Record<string, string>) {
  const body = new FormData();
  Object.entries(fields).forEach(([key, value]) => body.append(key, value));
  const response = await fetch(`${API}/${action}`, { method: 'POST', body });
  const data = await response.json();
  if (!response.ok) throw new Error(data.detail || 'Project operation failed.');
  return data;
}
interface ProjectLibraryState {
  projects: ProjectItem[];
  trashItems: TrashItem[];
  trashCount: number;
  viewMode: ViewMode;
  sortOption: SortOption;
  searchQuery: string;
  error: string | null;
  setViewMode: (mode: ViewMode) => void;
  setSortOption: (option: SortOption) => void;
  setSearchQuery: (query: string) => void;
  refresh: (folder?: string) => Promise<void>;
  fetchTrash: (folder?: string) => Promise<void>;
  restoreTrash: (item: TrashItem) => Promise<ProjectItem>;
  emptyTrash: (folder?: string) => Promise<void>;
  remember: (path: string) => void;
  touch: (path: string) => void;
  renameProject: (project: ProjectItem, name: string) => Promise<ProjectItem>;
  deleteProject: (project: ProjectItem) => Promise<string>;
}
export const useProjectLibraryStore = create<ProjectLibraryState>((set, get) => ({
  projects: saved(),
  trashItems: [],
  trashCount: 0,
  viewMode: (localStorage.getItem('genie3d:project_view_mode') as ViewMode) || 'list',
  sortOption: (localStorage.getItem('genie3d:project_sort_option') as SortOption) || 'recent',
  searchQuery: '', error: null,
  setViewMode: viewMode => { localStorage.setItem('genie3d:project_view_mode', viewMode); set({ viewMode }); },
  setSortOption: sortOption => { localStorage.setItem('genie3d:project_sort_option', sortOption); set({ sortOption }); },
  setSearchQuery: searchQuery => set({ searchQuery }),
  fetchTrash: async folder => {
    try {
      const data = await projectRequest('trash/list', { folder: folder || '' });
      set({ trashItems: data.items || [], trashCount: data.count || 0 });
    } catch { /* Fail silently if backend is offline or in mock test */ }
  },
  restoreTrash: async item => {
    const restored = await projectRequest('trash/restore', { path: item.path });
    const trashItems = get().trashItems.filter(t => t.id !== item.id);
    const projects = [restored, ...get().projects.filter(p => p.id !== restored.id)];
    persist(projects);
    set({ projects, trashItems, trashCount: trashItems.length });
    return restored;
  },
  emptyTrash: async folder => {
    try {
      await projectRequest('trash/empty', { folder: folder || '' });
      set({ trashItems: [], trashCount: 0 });
    } catch (err) {
      console.warn('Empty trash failed:', err);
    }
  },
  refresh: async folder => {
    try {
      const data = await projectRequest('list', { folder: folder || '', known_paths: JSON.stringify(get().projects.map(p => p.path)) });
      const opened = new Map(get().projects.map(project => [project.path.toLowerCase(), project.lastOpenedAt]));
      const normalized = Array.isArray(data.projects) ? data.projects.map((project: ProjectItem) => ({ ...normalizeProjectItem(project), lastOpenedAt: opened.get(project.path.toLowerCase()) })) : [];
      persist(normalized);
      set({ projects: normalized, error: null });
      void get().fetchTrash(folder);
    } catch { set({ error: 'Project library is unavailable. Check that the backend is running.' }); }
  },
  touch: path => {
    const projects = get().projects.map(project => project.path.toLowerCase() === path.toLowerCase() ? { ...project, lastOpenedAt: Date.now() } : project);
    persist(projects); set({ projects });
  },
  remember: path => {
    // Child documents remain represented by their group in the root library.
    // Opening thousands of members must not flatten them into recents.
    if (/[\\/]Groups[\\/]/i.test(path)) return;
    const id = path.toLowerCase();
    const existing = get().projects.find(p => p.id === id);
    const entry = { id, path, name: path.split(/[\\/]/).pop()!.replace(/\.genie3d$/i, ''), modifiedAt: Date.now(), createdAt: existing?.createdAt || Date.now() };
    const projects = [entry, ...get().projects.filter(p => p.id !== id)];
    persist(projects); set({ projects });
  },
  renameProject: async (project, name) => {
    const updated = normalizeProjectItem(await projectRequest('rename', { path: project.path, name }));
    const projects = get().projects.map(p => p.id === project.id ? updated : p);
    persist(projects); set({ projects }); return updated;
  },
  deleteProject: async project => {
    const result = await projectRequest('delete', { path: project.path });
    const projects = get().projects.filter(p => p.id !== project.id);
    persist(projects); set({ projects });
    void get().fetchTrash();
    return result.trash_path;
  },
}));
