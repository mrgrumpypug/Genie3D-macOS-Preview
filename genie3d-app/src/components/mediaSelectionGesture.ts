export interface SelectionBox { left: number; top: number; width: number; height: number }
type Point = { x: number; y: number };
type PointerStart = Pick<PointerEvent, 'button' | 'pointerId' | 'clientX' | 'clientY' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'target' | 'preventDefault'>;
export const MEDIA_LONG_PRESS_MS = 350;

// Segment intersection also visits cards skipped between two fast pointer samples.
export function segmentHitsBox(from: Point, to: Point, box: SelectionBox): boolean {
  let low = 0, high = 1;
  for (const [start, end, min, max] of [[from.x, to.x, box.left, box.left + box.width], [from.y, to.y, box.top, box.top + box.height]]) {
    const delta = end - start;
    if (!delta) { if (start < min || start > max) return false; continue; }
    const a = (min - start) / delta, b = (max - start) / delta;
    low = Math.max(low, Math.min(a, b)); high = Math.min(high, Math.max(a, b));
    if (low > high) return false;
  }
  return true;
}

export function createMediaSelectionGesture({ getSurface, getScrollSurface, getSelectedIds, setSelection, setBox, setAnchor }: {
  getSurface: () => HTMLDivElement | null;
  getScrollSurface?: () => HTMLDivElement | null;
  getSelectedIds: () => string[];
  setSelection: (ids: string[]) => void;
  setBox: (box: SelectionBox | null) => void;
  setAnchor: (id: string) => void;
}) {
  let gesture: {
    surface: HTMLDivElement; scrollSurface: HTMLDivElement; pointerId: number; kind: 'sweep' | 'marquee'; start: Point; last: Point;
    client: Point; base: string[]; visited: Set<string>; remove: boolean; active: boolean;
  } | null = null;
  let suppressClick = false;
  let frame = 0;
  let clickTimer = 0;
  let holdTimer = 0;
  const point = (surface: HTMLDivElement, x: number, y: number, scrollSurface = surface): Point => {
    const rect = surface.getBoundingClientRect();
    return { x: x - rect.left + scrollSurface.scrollLeft, y: y - rect.top + scrollSurface.scrollTop };
  };
  const publish = (ids: string[]) => {
    const current = getSelectedIds();
    if (ids.length !== current.length || ids.some((id, index) => id !== current[index])) setSelection(ids);
  };
  const sample = () => {
    const g = gesture;
    if (!g) return;
    const current = point(g.surface, g.client.x, g.client.y, g.scrollSurface);
    const distance = Math.hypot(current.x - g.start.x, current.y - g.start.y);
    if (!g.active && distance < 4) return;
    window.clearTimeout(holdTimer); holdTimer = 0;
    g.active = true;
    suppressClick = true;
    if (!g.surface.hasPointerCapture(g.pointerId)) g.surface.setPointerCapture(g.pointerId);
    const box = { left: Math.min(current.x, g.start.x), top: Math.min(current.y, g.start.y), width: Math.abs(current.x - g.start.x), height: Math.abs(current.y - g.start.y) };
    if (g.kind === 'marquee') setBox(g.scrollSurface === g.surface ? box : {
      ...box, left: box.left - g.scrollSurface.scrollLeft, top: box.top - g.scrollSurface.scrollTop,
    });
    const selected = new Set(g.base);
    const rect = g.surface.getBoundingClientRect();
    g.surface.querySelectorAll<HTMLElement>('[data-media-id]').forEach(card => {
      const r = card.getBoundingClientRect();
      const bounds = { left: r.left - rect.left + g.scrollSurface.scrollLeft, top: r.top - rect.top + g.scrollSurface.scrollTop, width: r.width, height: r.height };
      const id = card.dataset.mediaId!;
      if (g.kind === 'sweep') {
        if (segmentHitsBox(g.last, current, bounds)) g.visited.add(id);
      } else if (bounds.left < box.left + box.width && bounds.left + bounds.width > box.left && bounds.top < box.top + box.height && bounds.top + bounds.height > box.top) selected.add(id);
    });
    if (g.kind === 'sweep') for (const id of g.visited) { if (g.remove) selected.delete(id); else selected.add(id); }
    publish([...selected]);
    g.last = current;
  };
  const autoScroll = () => {
    frame = 0;
    const g = gesture;
    if (!g?.active) return;
    const rect = g.scrollSurface.getBoundingClientRect();
    if (g.client.x >= rect.left && g.client.x <= rect.right) {
      const delta = g.client.y < rect.top + 24 ? -Math.min(14, Math.max(0, (rect.top + 24 - g.client.y) / 2))
        : g.client.y > rect.bottom - 24 ? Math.min(14, Math.max(0, (g.client.y - rect.bottom + 24) / 2)) : 0;
      if (delta) { g.scrollSurface.scrollTop += delta; sample(); }
    }
    frame = window.requestAnimationFrame(autoScroll);
  };
  const move = (event: PointerEvent) => {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    gesture.client = { x: event.clientX, y: event.clientY };
    sample();
    if (gesture?.active) { event.preventDefault(); if (!frame) frame = window.requestAnimationFrame(autoScroll); }
  };
  const cleanup = () => {
    window.clearTimeout(holdTimer); holdTimer = 0;
    const g = gesture;
    gesture = null;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', cancelPointer);
    window.removeEventListener('blur', cancel);
    window.cancelAnimationFrame(frame); frame = 0;
    if (g?.surface.hasPointerCapture(g.pointerId)) g.surface.releasePointerCapture(g.pointerId);
    setBox(null);
    // The browser dispatches the trailing click after pointerup, before this timer.
    clickTimer = window.setTimeout(() => { suppressClick = false; }, 0);
  };
  const up = (event: PointerEvent) => {
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    move(event);
    if (!gesture.active && gesture.kind === 'marquee' && !gesture.visited.size) publish(gesture.base);
    cleanup();
  };
  const cancelPointer = (event: PointerEvent) => { if (gesture?.pointerId === event.pointerId) cleanup(); };
  const cancel = () => { cleanup(); };
  return {
    start(event: PointerStart) {
      window.clearTimeout(clickTimer); suppressClick = false;
      if (event.button !== 0 || gesture) return;
      const surface = getSurface();
      const target = event.target as Element;
      if (!surface || !target.closest || target.closest('button, input, select, textarea, .project-actions, .project-grid-tile:not([data-media-id]), .project-list-row:not([data-media-id])')) return;
      const scrollSurface = getScrollSurface?.() ?? surface;
      const rect = scrollSurface.getBoundingClientRect();
      if (event.clientY >= rect.top && event.clientY <= rect.bottom && event.clientX >= rect.left + scrollSurface.clientWidth && event.clientX <= rect.right) return; // Native scrollbar only; outer margins remain usable.
      const outerScroll = target.closest<HTMLElement>('.project-hub-scroll-area');
      if (outerScroll) {
        const outer = outerScroll.getBoundingClientRect();
        if (event.clientX >= outer.left + outerScroll.clientWidth && event.clientX <= outer.right) return;
      }
      const card = target.closest<HTMLElement>('[data-media-id]');
      const id = card?.dataset.mediaId;
      const checkbox = target.closest('.media-check');
      const base = [...getSelectedIds()];
      if (id && base.includes(id) && !checkbox) return; // Selected body keeps native Omnibox drag.
      if (id && event.shiftKey && !checkbox) return; // Preserve Shift-click range selection.
      const start = point(surface, event.clientX, event.clientY, scrollSurface);
      // Movement before the hold deadline commits to a box; a stationary card
      // hold commits to sweep. Once active, neither mode can become the other.
      gesture = { surface, scrollSurface, pointerId: event.pointerId, kind: checkbox ? 'sweep' : 'marquee', start, last: start,
        client: { x: event.clientX, y: event.clientY }, base: checkbox || event.ctrlKey || event.metaKey || event.shiftKey ? base : [],
        visited: new Set(id ? [id] : []), remove: Boolean(checkbox && id && base.includes(id)), active: Boolean(checkbox) };
      event.preventDefault();
      if (id) { setAnchor(id); (checkbox as HTMLElement | null ?? card)?.focus?.({ preventScroll: true }); }
      if (checkbox) { suppressClick = true; sample(); }
      else if (id) {
        // Publish the starting card while the pointer is still held, so the
        // existing selected highlight/checkmark confirms sweep activation.
        holdTimer = window.setTimeout(() => {
          holdTimer = 0;
          if (!gesture) return;
          gesture.kind = 'sweep';
          gesture.base = base;
          gesture.active = true;
          sample();
        }, MEDIA_LONG_PRESS_MS);
      }
      // Keep ordinary card clicks targeted at their card. Capture transfers to
      // the surface only after the hold activates; blank drags capture now.
      if (!id) surface.setPointerCapture(event.pointerId);
      window.addEventListener('pointermove', move, { passive: false });
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', cancelPointer);
      window.addEventListener('blur', cancel);
    },
    consumeClick(event: { preventDefault: () => void; stopPropagation: () => void }) {
      if (!suppressClick) return;
      suppressClick = false; event.preventDefault(); event.stopPropagation();
    },
    isSelecting: () => Boolean(gesture),
    cancel,
    dispose() { cleanup(); window.clearTimeout(clickTimer); suppressClick = false; },
  };
}
