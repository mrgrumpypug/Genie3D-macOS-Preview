import { useEffect } from 'react';
import { create } from 'zustand';

interface ExpandedViewState {
  activeCount: number;
  acquire: () => () => void;
}

/** Shared lifecycle for expanded panels; never changes the user's sidebar preference. */
export const useExpandedViewStore = create<ExpandedViewState>((set) => ({
  activeCount: 0,
  acquire: () => {
    set(state => ({ activeCount: state.activeCount + 1 }));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      set(state => ({ activeCount: state.activeCount - 1 }));
    };
  },
}));

/** Register an expanded view until it closes, navigates back, or unmounts. */
export function useExpandedView(active = true) {
  const acquire = useExpandedViewStore(state => state.acquire);
  useEffect(() => {
    if (active) return acquire();
  }, [active, acquire]);
}

export function navigationVisible(requestedOpen: boolean, expandedCount: number) {
  return requestedOpen && expandedCount === 0;
}
