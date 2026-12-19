import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './SettingsTipPopup.css';

export interface TipCard {
  title: string;
  description: string;
  mediaType?: 'video' | 'gif' | 'image';
  mediaUrl?: string;
  mediaAlt?: string;
}

export interface TipTopic {
  label: string;
  cards: TipCard[];
}

// One idea per card. Add approved artwork through mediaUrl; omit the media area until then.
export const SETTINGS_TIPS: Record<string, TipTopic> = {
  octree: {
    label: 'Octree Resolution',
    cards: [{
      title: 'Make room for finer details',
      description: 'Higher resolution can capture smaller shapes, but needs more memory and time. Start with Medium, then try a higher setting if you need more detail.',
    }],
  },
  steps: {
    label: 'Inference Steps',
    cards: [{
      title: 'Give your model a little more time',
      description: 'More steps give the model more chances to refine its shape. The default is a good start; extra steps take longer and may only make a small difference.',
    }],
  },
  guidance: {
    label: 'Guidance Scale',
    cards: [{
      title: 'Stay closer to your reference',
      description: 'Guidance controls how strongly your input steers the result. Start with the default, then make small changes. Higher values can exaggerate details.',
    }],
  },
  'advanced-pbr': {
    label: 'Advanced PBR',
    cards: [{
      title: 'Bring surfaces to life',
      description: 'Give surfaces color, shine and fine texture that respond to light. This option needs the SUPRA-Tex model set up and ready; check its status beside the switch.',
    }],
  },
  'semantic-materials': {
    label: 'Semantic Materials',
    cards: [{
      title: 'Edit materials separately',
      description: 'Try different finishes for fur, metal, plastic and glass. Check the detected areas in Materials before rebuilding the boundaries between them (3D material topology). This feature is experimental.',
    }],
  },
};

interface SettingsTipIconProps {
  tipKey: string;
  customTopic?: TipTopic;
}

export function SettingsTipIcon({ tipKey, customTopic }: SettingsTipIconProps) {
  const topic = customTopic || SETTINGS_TIPS[tipKey];
  const id = useId();
  const [isOpen, setIsOpen] = useState(false);
  const [cardIndex, setCardIndex] = useState(0);
  const [position, setPosition] = useState({ top: 12, left: 12 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const pinnedRef = useRef(false);
  const suppressFocusRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const close = useCallback((restoreFocus = false) => {
    clearTimer();
    pinnedRef.current = false;
    setIsOpen(false);
    if (restoreFocus) {
      suppressFocusRef.current = true;
      triggerRef.current?.focus();
      suppressFocusRef.current = false;
    }
  }, [clearTimer]);

  const open = () => {
    clearTimer();
    if (!suppressFocusRef.current) setIsOpen(true);
  };

  const closeLater = () => {
    clearTimer();
    timerRef.current = setTimeout(() => {
      const active = document.activeElement;
      if (!pinnedRef.current && active !== triggerRef.current && !popupRef.current?.contains(active)) close();
    }, 240);
  };

  const updatePosition = useCallback(() => {
    if (!triggerRef.current || !popupRef.current) return;
    const anchor = triggerRef.current.getBoundingClientRect();
    const popup = popupRef.current.getBoundingClientRect();
    let left = anchor.left - popup.width - 12;
    if (left < 12) left = anchor.right + 12;
    setPosition({
      left: Math.max(12, Math.min(left, window.innerWidth - popup.width - 12)),
      top: Math.max(12, Math.min(anchor.top + anchor.height / 2 - popup.height / 2, window.innerHeight - popup.height - 12)),
    });
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
    const observer = new ResizeObserver(updatePosition);
    if (popupRef.current) observer.observe(popupRef.current);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [isOpen, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !popupRef.current?.contains(target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    };
    const focusOutside = (event: FocusEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !popupRef.current?.contains(target)) close();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, true);
    document.addEventListener('focusin', focusOutside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('focusin', focusOutside);
    };
  }, [isOpen, close]);

  useEffect(() => () => clearTimer(), [clearTimer]);

  if (!topic?.cards.length) return null;
  const index = Math.min(cardIndex, topic.cards.length - 1);
  const card = topic.cards[index];

  return <>
    <button ref={triggerRef} type="button" className="settings-tip-trigger"
      aria-label={`Tips for ${topic.label}`} aria-expanded={isOpen} aria-haspopup="dialog" aria-controls={isOpen ? id : undefined}
      onMouseEnter={open} onMouseLeave={closeLater} onFocus={open} onBlur={closeLater}
      onClick={() => {
        if (pinnedRef.current) { close(); return; }
        pinnedRef.current = true;
        open();
        // The popup is mounted by the hover/focus event before a normal click.
        // Focus on the next frame also covers touch and programmatic activation.
        requestAnimationFrame(() => closeRef.current?.focus());
      }}
    >?</button>
    {isOpen && createPortal(
      <div ref={popupRef} id={id} role="dialog" aria-label={`About ${topic.label}`}
        aria-describedby={`${id}-description`} className="settings-tip-card"
        style={{ top: position.top, left: position.left }}
        onMouseEnter={clearTimer} onMouseLeave={closeLater} onFocusCapture={clearTimer} onBlurCapture={closeLater}>
        <div className="settings-tip-topline">
          <span>{topic.label}</span>
          <button ref={closeRef} type="button" className="settings-tip-button" aria-label="Close tip" onClick={() => close(true)}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
          </button>
        </div>
        {card.mediaUrl && <div className="settings-tip-media">
          {card.mediaType === 'video'
            ? <video src={card.mediaUrl} controls playsInline preload="none" aria-label={card.mediaAlt || card.title} />
            : <img src={card.mediaUrl} alt={card.mediaAlt || ''} />}
        </div>}
        <div className="settings-tip-copy" aria-live="polite" aria-atomic="true">
          <h3>{card.title}</h3>
          <p id={`${id}-description`}>{card.description}</p>
        </div>
        {topic.cards.length > 1 && <nav className="settings-tip-pages" aria-label="Tip pages">
          <button type="button" className="settings-tip-button" aria-label="Previous tip" onClick={() => setCardIndex((index - 1 + topic.cards.length) % topic.cards.length)}>‹</button>
          <span>{index + 1} / {topic.cards.length}</span>
          <button type="button" className="settings-tip-button" aria-label="Next tip" onClick={() => setCardIndex((index + 1) % topic.cards.length)}>›</button>
        </nav>}
      </div>, document.body)}
  </>;
}
