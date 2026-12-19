import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export function ProjectGenerationControls({ open, onClose, onCreate }: {
  open: boolean; onClose: () => void; onCreate: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const [position, setPosition] = useState({ left: 16, top: 64 });
  const close = useRef(onClose); close.current = onClose;
  useLayoutEffect(() => {
    if (!open) return;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const anchor = trigger.current?.getBoundingClientRect();
    const width = Math.min(320, window.innerWidth - 24);
    const height = menu.current?.offsetHeight ?? 190;
    setPosition({ left: Math.max(12, Math.min(anchor?.left ?? 16, window.innerWidth - width - 12)),
      top: Math.max(12, Math.min((anchor?.bottom ?? 48) + 6, window.innerHeight - height - 12)) });
    menu.current?.querySelector<HTMLButtonElement>('[data-queue-choice]')?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) close.current(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close.current(); }
    };
    const dismiss = () => close.current();
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('resize', dismiss);
      if (trigger.current?.isConnected) trigger.current.focus();
    };
  }, [open]);
  if (!open) return null;
  return createPortal(<div ref={menu} className="popup-glass-surface project-generation-menu" style={position}
    role="menu" aria-label="Generation scheduling" onKeyDown={event => {
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault(); menu.current?.querySelector<HTMLButtonElement>('[data-queue-choice]')?.focus();
      }
      if (event.key === 'Tab') close.current();
    }}>
    <button type="button" role="menuitem" aria-disabled="true" tabIndex={-1} className="project-generation-choice is-unavailable">
      <span aria-hidden="true">⇉</span><span><strong>Simultaneous generation</strong>
        <small>Unavailable with the current generation pipeline. New work will queue.</small></span>
    </button>
    <button type="button" role="menuitem" data-queue-choice className="project-generation-choice" onClick={onCreate}>
      <span aria-hidden="true">≡</span><span><strong>Queue after all is generated</strong>
        <small>Prepare a new project now. Its generation stays on hold.</small></span>
      <span className="project-generation-check" aria-label="Default">✓</span>
    </button>
  </div>, document.body);
}
