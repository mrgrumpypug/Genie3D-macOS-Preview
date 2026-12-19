import { create } from 'zustand';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useProjectStore } from './useProjectStore';

export type ExplorerTarget =
  | { kind: 'source'; index: number }
  | { kind: 'prompt' }
  | { kind: 'concept' | 'mask' | 'mesh'; id: string }
  | { kind: 'cutter-source'; role: 'original' | 'image' | 'drawing' }
  | { kind: 'cutter-view'; mode: 'outline' | 'details' | 'preview' }
  | { kind: 'settings' | 'export' };

interface ExplorerState {
  open: boolean;
  expanded: Record<string, boolean>;
  navigating: boolean;
  error: string | null;
  guard: (() => Promise<void>) | null;
  editorBlockedReason: string;
  setOpen: (open: boolean) => void;
  toggleGroup: (id: string) => void;
}

export const useProjectExplorer = create<ExplorerState>(set => ({
  open: false, expanded: { sources: true, concepts: true, meshes: true },
  navigating: false, error: null, guard: null, editorBlockedReason: '',
  setOpen: open => set({ open }),
  toggleGroup: id => set(state => ({ expanded: { ...state.expanded, [id]: state.expanded[id] === false } })),
}));

// A single live editor owns preservation. Keep the latest callback without
// registering on every canvas render; cleanup cannot remove a newer owner.
export function useProjectNavigationGuard(preserve: () => Promise<void>, blockedReason = '', active = true) {
  const latest = useRef(preserve);
  useLayoutEffect(() => { latest.current = preserve; });
  useEffect(() => {
    if (!active) return;
    const guard = () => latest.current();
    useProjectExplorer.setState({ guard });
    useProjectStore.setState({ preserveEditor: guard });
    return () => {
      if (useProjectStore.getState().preserveEditor === guard) useProjectStore.setState({ preserveEditor: null });
      if (useProjectExplorer.getState().guard === guard) useProjectExplorer.setState({ guard: null, editorBlockedReason: '' });
    };
  }, [active]);
  useEffect(() => { if (active) useProjectExplorer.setState({ editorBlockedReason: blockedReason }); }, [active, blockedReason]);
}

export async function runProjectNavigation(action: () => void | Promise<void>): Promise<boolean> {
  if (useProjectExplorer.getState().navigating) return false;
  useProjectExplorer.setState({ navigating: true, error: null });
  try {
    await useProjectExplorer.getState().guard?.();
    await action();
    return true;
  } catch (error) {
    useProjectExplorer.setState({ error: error instanceof Error ? error.message : String(error) });
    return false;
  } finally {
    useProjectExplorer.setState({ navigating: false });
  }
}

export function closeProjectExplorer() {
  useProjectExplorer.getState().setOpen(false);
  document.querySelector<HTMLButtonElement>('[data-project-explorer-toggle]')?.focus();
}
