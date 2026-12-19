export const MEDIA_LIBRARY_DRAG_TYPE = 'application/x-genie3d-media-library';

/** End hover feedback even when an internal drag is cancelled outside the drop target. */
export function listenForMediaDragReset(target: Pick<Window, 'addEventListener' | 'removeEventListener'>, reset: () => void) {
  const events = ['dragend', 'drop', 'blur', 'pointerdown', 'pointerup', 'pointercancel'] as const;
  const escape = (event: Event) => { if ((event as KeyboardEvent).key === 'Escape') reset(); };
  for (const name of events) target.addEventListener(name, reset, true);
  target.addEventListener('keydown', escape, true);
  return () => {
    for (const name of events) target.removeEventListener(name, reset, true);
    target.removeEventListener('keydown', escape, true);
  };
}

export interface MediaSelectionModifiers {
  toggle: boolean;
  range: boolean;
}

export interface MediaSelectionResult {
  selectedIds: string[];
  anchorId: string;
}

export function nextMediaSelection(
  orderedIds: string[],
  selectedIds: string[],
  clickedId: string,
  anchorId: string | null,
  modifiers: MediaSelectionModifiers,
): MediaSelectionResult {
  // Card bodies require an explicit modifier; plain clicks preserve the group.
  if (!modifiers.toggle && !modifiers.range) return { selectedIds, anchorId: anchorId ?? clickedId };

  const clickedIndex = orderedIds.indexOf(clickedId);
  if (clickedIndex < 0) return { selectedIds, anchorId: clickedId };

  if (modifiers.range && anchorId) {
    const anchorIndex = orderedIds.indexOf(anchorId);
    if (anchorIndex >= 0) {
      const start = Math.min(anchorIndex, clickedIndex);
      const end = Math.max(anchorIndex, clickedIndex);
      const rangeIds = orderedIds.slice(start, end + 1);
      return {
        selectedIds: modifiers.toggle
          ? orderedIds.filter(id => selectedIds.includes(id) || rangeIds.includes(id))
          : rangeIds,
        anchorId,
      };
    }
  }

  if (modifiers.toggle) {
    return {
      selectedIds: selectedIds.includes(clickedId)
        ? selectedIds.filter(id => id !== clickedId)
        : orderedIds.filter(id => selectedIds.includes(id) || id === clickedId),
      anchorId: clickedId,
    };
  }

  return { selectedIds: [clickedId], anchorId: clickedId };
}

export function mediaDragIds(orderedIds: string[], selectedIds: string[], draggedId: string): string[] {
  if (!selectedIds.includes(draggedId)) return [draggedId];
  return orderedIds.filter(id => selectedIds.includes(id));
}

export function parseMediaDragIds(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}
