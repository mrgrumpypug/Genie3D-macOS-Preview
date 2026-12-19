import { createContext, useContext, useLayoutEffect, useRef, type RefObject } from 'react';
import { useIsPresent } from 'framer-motion';
import { create } from 'zustand';
import { useProjectStore } from './useProjectStore';

const editShortcuts = [
  { id: 'undo', label: 'Undo', shortcut: 'Ctrl+Z' },
  { id: 'redo', label: 'Redo', shortcut: 'Ctrl+Y' },
  { id: 'zoomIn', label: 'Zoom In', shortcut: '+', separatorBefore: true },
  { id: 'zoomOut', label: 'Zoom Out', shortcut: '−' },
  { id: 'fit', label: 'Fit to View', shortcut: 'Ctrl+0' },
  { id: 'actual', label: 'Actual Pixels (1:1)', shortcut: 'Ctrl+1' },
  { id: 'smallerBrush', label: 'Smaller Brush', shortcut: '[', separatorBefore: true },
  { id: 'largerBrush', label: 'Larger Brush', shortcut: ']' },
] as const;

type Edit = typeof editShortcuts[number]['id'];
type Actions = Partial<Record<Edit, () => void>>;

export const ViewportEditsBlocked = createContext(false);
const useEditor = create<{ owner: RefObject<Actions> | null; available: Set<Edit> }>(
  () => ({ owner: null, available: new Set() }),
);

export function useEditMenu(open: boolean) {
  const available = useEditor(s => open ? s.available : null);
  return editShortcuts.map(item => ({
    ...item,
    disabled: !available?.has(item.id),
    action: () => useEditor.getState().owner?.current[item.id]?.(),
  }));
}

function shortcut(event: KeyboardEvent): Edit | undefined {
  if (event.altKey || event.isComposing || event.defaultPrevented) return;
  const key = event.key.toLowerCase();
  if (event.ctrlKey || event.metaKey) {
    if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
    if (key === 'y') return 'redo';
    if (key === '0') return 'fit';
    if (key === '1') return 'actual';
  } else {
    if (key === '[') return 'smallerBrush';
    if (key === ']') return 'largerBrush';
  }
  if (key === '+' || key === '=') return 'zoomIn';
  if (key === '-' || key === '_') return 'zoomOut';
}

// The foreground editor owns both menu actions and keys. Never fall through
// to the scene beneath a surface editor, or to an outgoing project.
export function useViewportEdits(actions: Actions, active = true) {
  const present = useIsPresent();
  const blocked = useContext(ViewportEditsBlocked);
  const modal = useProjectStore(s => s.isHubOpen || s.isCloseGuardOpen);
  const enabled = active && present && !blocked && !modal;
  const latest = useRef(actions);
  useLayoutEffect(() => {
    if (!enabled) return;
    latest.current = actions;
    // Pointer movement can re-render the canvas without changing any menu state.
    const { owner, available } = useEditor.getState();
    if (owner === latest && editShortcuts.every(({ id }) => available.has(id) === !!actions[id])) return;
    const ids = editShortcuts.filter(({ id }) => actions[id]).map(item => item.id);
    useEditor.setState({ owner: latest, available: new Set(ids) });
  });

  useLayoutEffect(() => {
    if (!enabled) return;
    const keydown = (event: KeyboardEvent) => {
      if (useEditor.getState().owner !== latest) return;
      if (event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.closest('input, textarea, select, dialog[open]'))) return;
      const id = shortcut(event);
      if (!id || !(id in latest.current)) return;
      event.preventDefault();
      latest.current[id]?.();
    };
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('keydown', keydown);
      if (useEditor.getState().owner === latest) useEditor.setState({ owner: null, available: new Set() });
    };
  }, [enabled]);
}
