import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isTauri } from '@tauri-apps/api/core';
import { useDesktopTooltip } from './useDesktopTooltip';

/** Delegate legacy labels to the native surface, or an unclipped browser portal. */
export function GlobalTooltips() {
  const native = useDesktopTooltip();
  const nativeRef = useRef(native);
  useEffect(() => { nativeRef.current = native; });
  const [label, setLabel] = useState<{ text: string; x: number; y: number } | null>(null);
  useEffect(() => {
    document.documentElement.classList.add('managed-tooltips');
    let current: HTMLElement | null = null;
    const hide = () => { current = null; nativeRef.current.hide(); setLabel(null); };
    const show = (event: Event) => {
      const element = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-tooltip]') : null;
      if (element === current) return;
      hide();
      const text = element?.dataset.tooltip;
      if (!element || !text) return;
      current = element;
      if (isTauri()) nativeRef.current.show(element, text);
      else {
        const rect = element.getBoundingClientRect();
        let x = rect.left;
        let y = rect.bottom + 6;
        if (rect.left < 70) {
          x = rect.right + 6;
          y = rect.top + Math.max(0, (rect.height - 24) / 2);
        }
        setLabel({
          text,
          x: Math.max(8, Math.min(x, window.innerWidth - 240)),
          y: Math.max(8, Math.min(y, window.innerHeight - 40)),
        });
      }
    };
    const leave = (event: Event) => {
      const related = (event as MouseEvent).relatedTarget;
      if (!(related instanceof Node) || !current?.contains(related)) hide();
    };
    document.addEventListener('pointerover', show);
    document.addEventListener('pointerout', leave);
    document.addEventListener('focusin', show);
    document.addEventListener('focusout', hide);
    document.addEventListener('pointerdown', hide);
    document.addEventListener('keydown', hide);
    document.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    window.addEventListener('blur', hide);
    return () => {
      hide(); document.documentElement.classList.remove('managed-tooltips');
      document.removeEventListener('pointerover', show);
      document.removeEventListener('pointerout', leave);
      document.removeEventListener('focusin', show);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('pointerdown', hide);
      document.removeEventListener('keydown', hide);
      document.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
      window.removeEventListener('blur', hide);
    };
  }, []);
  return label && createPortal(
    <div
      role="tooltip"
      style={{
        position: 'fixed',
        left: label.x,
        top: label.y,
        width: 'max-content',
        maxWidth: 240,
        padding: '4px 8px',
        zIndex: 2147483647,
        pointerEvents: 'none',
        fontSize: 11,
        lineHeight: '15px',
        color: '#e2e8f0',
        background: '#0e1420',
        border: '1px solid #334155',
        borderRadius: 5,
        whiteSpace: label.text.length > 40 ? 'normal' : 'nowrap',
        overflowWrap: 'break-word',
        boxShadow: '0 4px 14px rgba(0,0,0,0.6)',
      }}
    >
      {label.text}
    </div>,
    document.body
  );
}
