import { create } from 'zustand';
import { mediaLibraryApiBase, mediaLibraryFileUrl } from './mediaLibraryTransport';

export interface MediaItem {
  id: string;
  name: string;
  path: string;
  url: string;
  size: number;
  modifiedAt: number;
}

const API = mediaLibraryApiBase();

interface MediaLibraryState {
  items: MediaItem[];
  selectedIds: string[];
  selectionResetVersion: number;
  isLoading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  setSelection: (ids: string[]) => void;
  toggleSelect: (id: string) => void;
  selectAll: () => void;
  clearSelection: () => void;
  importFiles: (files: File[]) => Promise<void>;
  deleteItem: (name: string) => Promise<void>;
  filesForIds: (ids: string[]) => Promise<File[]>;
  loadSelectedIntoOmnibox: () => Promise<number>;
  loadItemIntoOmnibox: (item: MediaItem) => Promise<number>;
}

export const useMediaLibraryStore = create<MediaLibraryState>((set, get) => ({
  items: [],
  selectedIds: [],
  selectionResetVersion: 0,
  isLoading: false,
  error: null,

  refresh: async () => {
    set({ isLoading: true, error: null });
    try {
      const res = await fetch(`${API}/list`);
      if (!res.ok) throw new Error('Could not fetch media library');
      const data = await res.json();
      const items: MediaItem[] = data.items || [];
      const available = new Set(items.map(item => item.id));
      set(state => ({ items, selectedIds: state.selectedIds.filter(id => available.has(id)), isLoading: false }));
    } catch (err) {
      set({ error: String(err), isLoading: false });
    }
  },

  setSelection: (ids: string[]) => {
    const available = new Set(get().items.map(item => item.id));
    set({ selectedIds: ids.filter((id, index) => available.has(id) && ids.indexOf(id) === index) });
  },

  toggleSelect: (id: string) => {
    const current = get().selectedIds;
    if (current.includes(id)) {
      set({ selectedIds: current.filter(item => item !== id) });
    } else {
      set({ selectedIds: [...current, id] });
    }
  },

  selectAll: () => {
    set({ selectedIds: get().items.map(item => item.id) });
  },

  clearSelection: () => {
    // A Clear request also cancels transient drag/selection feedback, even if
    // the selected-ID list was already empty.
    set(state => ({ selectedIds: [], selectionResetVersion: state.selectionResetVersion + 1 }));
  },

  importFiles: async (files: File[]) => {
    for (const file of files) {
      const form = new FormData();
      form.append('file', file);
      const response = await fetch(`${API}/save`, { method: 'POST', body: form });
      if (!response.ok) throw new Error(`Could not import ${file.name}`);
    }
    await get().refresh();
  },

  deleteItem: async (name: string) => {
    try {
      const form = new FormData();
      form.append('name', name);
      const response = await fetch(`${API}/delete`, { method: 'POST', body: form });
      if (!response.ok) throw new Error(`Could not delete ${name}`);
      set(state => ({
        items: state.items.filter(item => item.name !== name),
        selectedIds: state.selectedIds.filter(id => !state.items.some(item => item.name === name && item.id === id)),
      }));
    } catch (err) {
      console.error('Failed to delete media item:', err);
      throw err;
    }
  },

  filesForIds: async (ids: string[]) => {
    let items = get().items;
    if (items.length === 0) {
      await get().refresh();
      items = get().items;
    }
    const requested = new Set(ids);
    const targets = items.filter(item => requested.has(item.id) || requested.has(item.name));
    const targetIds = new Set(targets.map(item => item.id));
    const targetNames = new Set(targets.map(item => item.name));
    const unmatched = ids.filter(id => !targetIds.has(id) && !targetNames.has(id));

    const files: File[] = [];
    for (const item of targets) {
      try {
        const url = `${mediaLibraryFileUrl(item.name)}&_t=${item.modifiedAt || Date.now()}`;
        const res = await fetch(url, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`Could not read ${item.name} (HTTP ${res.status})`);
        const blob = await res.blob();
        const extension = item.name.split('.').pop()?.toLowerCase();
        const mime = blob.type || (extension === 'png' ? 'image/png' : extension === 'webp' ? 'image/webp' : 'image/jpeg');
        files.push(new File([blob], item.name, { type: mime, lastModified: item.modifiedAt }));
      } catch (err) {
        console.warn('Could not load media item blob:', err);
      }
    }
    for (const name of unmatched) {
      try {
        const url = `${mediaLibraryFileUrl(name)}&_t=${Date.now()}`;
        const res = await fetch(url, { cache: 'no-cache' });
        if (!res.ok) continue;
        const blob = await res.blob();
        const extension = name.split('.').pop()?.toLowerCase();
        const mime = blob.type || (extension === 'png' ? 'image/png' : extension === 'webp' ? 'image/webp' : 'image/jpeg');
        files.push(new File([blob], name, { type: mime, lastModified: Date.now() }));
      } catch (err) {
        console.warn('Could not load fallback media blob:', err);
      }
    }
    if ((targets.length > 0 || ids.length > 0) && files.length === 0) {
      throw new Error('Could not load the selected images from the Media Library.');
    }
    return files;
  },

  loadSelectedIntoOmnibox: async () => {
    const files = await get().filesForIds(get().selectedIds);
    if (files.length) {
      window.dispatchEvent(new CustomEvent('genie:load-media', { detail: { files } }));
    }
    return files.length;
  },

  loadItemIntoOmnibox: async (item: MediaItem) => {
    const files = await get().filesForIds([item.id]);
    if (files.length) window.dispatchEvent(new CustomEvent('genie:load-media', { detail: { files } }));
    return files.length;
  },
}));
