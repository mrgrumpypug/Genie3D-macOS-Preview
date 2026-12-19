export const DOCUMENT_DRAG_TYPE = 'application/x-genie3d-document';
/** Serializable references only: never retain loaded scenes, files or editor undo buffers. */
export interface DocumentRef {
  id: string;
  type: string;
  label: string;
  source: { provider: string; key: string; project?: string; session?: string };
  thumbnail?: string;
  icon?: string;
  dirty?: boolean;
  metadata?: Record<string, unknown>;
  view?: Record<string, unknown>;
}

export interface Tabs {
  tabs: DocumentRef[];
  active: string | null;
  closed: DocumentRef[];
  visible: boolean;
}
export const emptyTabs = (): Tabs => ({ tabs: [], active: null, closed: [], visible: false });
export function openTab(state: Tabs, document: DocumentRef): Tabs {
  return { ...state, tabs: state.tabs.some(tab => tab.id === document.id) ? state.tabs.map(tab => tab.id === document.id ? { ...tab, ...document, view: document.view ?? tab.view } : tab) : [...state.tabs, document],
    active: document.id, visible: true, closed: state.closed.filter(tab => tab.id !== document.id) };
}
export function closeTabs(state: Tabs, ids: string[]): Tabs {
  const closing = state.tabs.filter(tab => ids.includes(tab.id));
  const tabs = state.tabs.filter(tab => !ids.includes(tab.id));
  const index = state.tabs.findIndex(tab => tab.id === state.active);
  // Closed read-only views retain context, never claim to preserve unsaved edits.
  const closed = [...state.closed.filter(tab => !ids.includes(tab.id)), ...closing.map(tab => ({ ...tab, dirty: false }))].slice(-20);
  return { ...state, tabs, closed, active: tabs.some(tab => tab.id === state.active) ? state.active : tabs[Math.min(index, tabs.length - 1)]?.id ?? null,
    visible: tabs.length > 0 && state.visible };
}

export function navigationKey(event: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>): -1 | 1 | 0 {
  if (event.ctrlKey || event.metaKey || event.shiftKey) return 0;
  if (event.key === 'BrowserBack' || (event.altKey && event.key === 'ArrowLeft')) return -1;
  if (event.key === 'BrowserForward' || (event.altKey && event.key === 'ArrowRight')) return 1;
  return 0;
}
