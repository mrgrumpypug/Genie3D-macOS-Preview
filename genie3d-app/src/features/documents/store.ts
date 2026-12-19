import { create } from 'zustand';
import { closeTabs, emptyTabs, openTab, type DocumentRef, type Tabs } from './core';
import { readDocumentPreferences, saveDocumentPreferences } from './preferences';

interface DockState extends Tabs {
  width: number;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
  open: (document: DocumentRef) => void;
  close: (ids: string[]) => void;
  hide: () => void;
  reveal: () => void;
  resize: (width: number) => void;
  updateView: (id: string, view: Record<string, unknown>) => void;
}
export const useDocumentDock = create<DockState>(set => ({
  ...emptyTabs(), width: readDocumentPreferences().width, expanded: false,
  setExpanded: expanded => set({ expanded }),
  open: document => set(state => openTab(state, document)),
  close: ids => set(state => closeTabs(state, ids)),
  hide: () => set({ visible: false }), reveal: () => set({ visible: true }),
  resize: width => { const value = Math.max(280, Math.min(4096, width)); saveDocumentPreferences({ width: value }); set({ width: value }); },
  updateView: (id, view) => set(state => ({ tabs: state.tabs.map(tab => tab.id === id ? { ...tab, view } : tab) })),
}));

