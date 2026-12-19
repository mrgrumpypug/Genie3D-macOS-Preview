import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { InstructionsPanel, ViewPanel, menuPanelStyle, menuKeys } from './ModelMenuPanels';
import type { MenuAction, MenuSnapshot } from './modelMenuProtocol';
import type { ViewOption } from './ModelPicker';

function position(anchor: DOMRect, width: number, height: number) {
  const x = anchor.right + 4 + width <= window.innerWidth - 8 ? anchor.right + 4 : anchor.left - width - 4;
  return { left: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    top: Math.max(8, Math.min(anchor.top, window.innerHeight - height - 8)) };
}

// Sibling body portals sample the main document, including the composer border.
// Nesting a panel under another backdrop-filter (or a native window) isolates it.
export function ModelInstructionsMenu({ anchor, options, viewMode, onSelect, onClose, onEnter, onLeave }: {
  anchor: HTMLElement;
  options: ViewOption[];
  viewMode: string;
  onSelect: (id: string) => void;
  onClose: () => void;
  onEnter: () => void;
  onLeave: () => void;
}) {
  const [viewOpen, setViewOpen] = useState(false);
  const [instructionsPosition, setInstructionsPosition] = useState({ left: 0, top: 0 });
  const [viewPosition, setViewPosition] = useState({ left: 0, top: 0 });
  const instructionsRef = useRef<HTMLDivElement>(null);
  const viewsRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const update = () => {
      const instructions = instructionsRef.current?.getBoundingClientRect();
      setInstructionsPosition(position(anchor.getBoundingClientRect(), instructions?.width ?? 220, instructions?.height ?? 104));
      const views = viewsRef.current?.getBoundingClientRect();
      const view = instructionsRef.current?.querySelector<HTMLButtonElement>('[data-menu-trigger="view"]');
      if (view) setViewPosition(position(view.getBoundingClientRect(), views?.width ?? 216, views?.height ?? 264));
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    const dismiss = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!anchor.contains(target) && !instructionsRef.current?.contains(target) && !viewsRef.current?.contains(target)) onClose();
    };
    document.addEventListener('mousedown', dismiss);
    return () => { window.removeEventListener('resize', update); window.removeEventListener('scroll', update, true); document.removeEventListener('mousedown', dismiss); };
  }, [anchor, onClose]);

  useLayoutEffect(() => {
    const view = instructionsRef.current?.querySelector<HTMLButtonElement>('[data-menu-trigger="view"]');
    if (viewOpen && view) {
      const views = viewsRef.current?.getBoundingClientRect();
      setViewPosition(position(view.getBoundingClientRect(), views?.width ?? 216, views?.height ?? 264));
    }
  }, [instructionsPosition.left, instructionsPosition.top, viewOpen]);

  const openView = () => {
    setViewOpen(true);
  };
  const snapshot: MenuSnapshot = { models: [], selectedModelId: '', totalVramGb: 0, intakeMode: 'single', options, viewMode, instructionsOpen: true, viewOpen };
  const action = (event: MenuAction) => {
    if (event.type === 'view' && event.id) onSelect(event.id);
    if (event.type === 'open') {
      openView();
      if (event.keyboard) requestAnimationFrame(() => viewsRef.current?.querySelector<HTMLButtonElement>('button')?.focus());
    }
  };
  const panelStyle = { ...menuPanelStyle, position: 'fixed' as const, zIndex: 20001, maxWidth: 'calc(100vw - 16px)', maxHeight: 'calc(100dvh - 16px)' };
  return createPortal(<>
    <div ref={instructionsRef} className="popup-glass-surface omnibox-popup" data-model-submenu="instructions" role="menu" aria-label="Instructions"
      onMouseEnter={onEnter} onMouseLeave={onLeave}
      onKeyDown={event => menuKeys(event, () => { if (viewOpen) setViewOpen(false); else { onClose(); anchor.focus(); } })}
      style={{ ...panelStyle, ...instructionsPosition, width: 220 }}>
      <InstructionsPanel snapshot={snapshot} onAction={action} />
    </div>
    {viewOpen && <div ref={viewsRef} className="popup-glass-surface omnibox-popup" data-model-submenu="view" role="menu" aria-label="View"
      onMouseEnter={onEnter} onMouseLeave={onLeave}
      onKeyDown={event => menuKeys(event, () => { setViewOpen(false); instructionsRef.current?.querySelector<HTMLButtonElement>('[data-menu-trigger="view"]')?.focus(); })}
      style={{ ...panelStyle, ...viewPosition, width: 216 }}>
      <ViewPanel snapshot={snapshot} onAction={action} />
    </div>}
  </>, document.body);
}
