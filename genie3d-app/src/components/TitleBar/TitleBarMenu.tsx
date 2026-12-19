import { useLayoutEffect, useRef } from 'react';
import { motion, useReducedMotion } from 'framer-motion';

export interface MenuItem {
  label: string;
  shortcut?: string;
  action: () => void;
  checked?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
}

interface TitleBarMenuProps {
  label: string;
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  items: MenuItem[];
}

export function TitleBarMenu({ label, isOpen, onToggle, onClose, items }: TitleBarMenuProps) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();

  useLayoutEffect(() => {
    if (!isOpen) return;
    const position = () => {
      const menu = panel.current;
      if (!menu || !root.current) return;
      const available = window.innerWidth - root.current.getBoundingClientRect().left - 6;
      menu.style.left = Math.min(0, available - menu.offsetWidth) + 'px';
    };
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      event.preventDefault();
      onClose();
      trigger.current?.focus();
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('focusin', outside);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('focusin', outside);
      window.removeEventListener('keydown', escape, true);
    };
  }, [isOpen, onClose]);

  return (
    <div ref={root} className="titlebar-menu" onKeyDown={event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      if (!isOpen) onToggle();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      requestAnimationFrame(() => {
        const choices = Array.from(panel.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? []);
        if (!choices.length) return;
        const index = choices.findIndex(item => item === document.activeElement);
        const start = index < 0 && direction < 0 ? 0 : index;
        choices[(start + direction + choices.length) % choices.length]?.focus();
      });
    }}>
      <button ref={trigger} type="button" className={`titlebar-menu-item ${isOpen ? 'active' : ''}`}
        aria-expanded={isOpen} onClick={onToggle}>
        {label}
      </button>
      {isOpen && (
        <motion.div ref={panel} className="titlebar-menu-panel" role="group" aria-label={label}
          initial={reducedMotion ? false : { opacity: 0, y: -2 }}
          animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.1 }}>
          {items.map(item => (
            <div key={item.label}>
              {item.separatorBefore && <div className="titlebar-menu-divider" />}
              <button type="button" className="titlebar-menu-action" disabled={item.disabled}
                aria-pressed={item.checked} onClick={() => {
                  trigger.current?.focus();
                  onClose();
                  item.action();
                }}>
                <span>{item.label}</span>
                {item.shortcut && <span className="titlebar-shortcut">{item.shortcut}</span>}
                {item.checked && <span aria-hidden="true" className="titlebar-check">✓</span>}
              </button>
            </div>
          ))}
        </motion.div>
      )}
    </div>
  );
}
