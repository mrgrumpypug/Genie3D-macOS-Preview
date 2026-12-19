import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';
import { useReducedMotion } from 'framer-motion';
import { GuidanceGraphic } from './GuidanceGraphics';
import { GuidanceInk } from './GuidanceInk';
import type { GuidanceCardSpec } from './types';
import { QUICK_TIPS_ID, useGuidanceStore } from './useGuidanceStore';
import './quickTipDeck.css';

function Chevron({ back = false }: { back?: boolean }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7">
    <path d={back ? 'M10 4 6 8l4 4' : 'm6 4 4 4-4 4'} />
  </svg>;
}

export function QuickTipDeck({ tips, waitingForHome }: { tips: GuidanceCardSpec[]; waitingForHome: boolean }) {
  const dismiss = useGuidanceStore(state => state.dismissCard);
  const reduce = useReducedMotion();
  const deck = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; start: number } | null>(null);
  const current = useGuidanceStore(state => state.currentQuickTipId);
  const setCurrent = useGuidanceStore(state => state.showQuickTip);
  const skipTips = useGuidanceStore(state => state.dismissedForeverIds.includes(QUICK_TIPS_ID));
  const setSkipTips = useGuidanceStore(state => state.setSkipQuickTips);
  const index = Math.max(0, tips.findIndex(tip => tip.id === current));
  const count = tips.length;
  const front = tips[index];
  const next = (delta: number) => tips[(index + delta + count) % count];
  const restore = useRef<string | null>(null);

  // The actual card changes depth, so transfer keyboard focus to the same control.
  useLayoutEffect(() => {
    if (!restore.current) return;
    const active = deck.current?.querySelector<HTMLElement>('[data-depth="0"]');
    const control = active?.querySelector<HTMLElement>(`[data-control="${restore.current}"]`);
    (control ?? active)?.focus({ preventScroll: true });
    restore.current = null;
  }, [front.id]);

  function turn(delta: number, offset = 0, action: 'step' | 'jump' = 'step') {
    const card = deck.current?.querySelector<HTMLElement>('[data-depth="0"]');
    if (!card || delta === 0) return;
    const target = next(delta);
    const focus = document.activeElement;
    if (focus instanceof HTMLElement && card.contains(focus)) {
      restore.current = focus.dataset.control ?? 'dismiss';
    }
    // A rapid reversal can bring back a card that is still in flight.
    deck.current?.getAnimations({ subtree: true }).forEach(animation => {
      if (animation.id === 'quick-tip-turn') animation.cancel();
    });
    if (!reduce && count > 1 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      // Fade a page jump in place. A swipe continues a short distance from
      // the release point before the card settles into its new depth.
      const drift = action === 'jump' ? 0 : (delta > 0 ? -1 : 1) * card.offsetWidth * .065;
      const back = Math.min(3, (index - tips.indexOf(target) + count) % count);
      card.animate([
        { transform: `translateX(${offset}px)`, opacity: 1, zIndex: 6 },
        { transform: `translate(${offset + drift}px, -3px) scale(.978)`, opacity: 0, zIndex: 6, offset: .56 },
        { transform: `translateY(var(--depth-${back})) scale(.9)`, opacity: 0, zIndex: 0, offset: .57 },
        { opacity: back < 3 ? 1 : 0, zIndex: 0 },
      ], { id: 'quick-tip-turn', duration: 520, easing: 'ease-in-out' });
    }
    setCurrent(target.id);
  }

  function hideStack() {
    for (const tip of tips) dismiss(tip.id);
  }

  // An idle Home sends keys to the body. Leave cursor movement, menus and
  // other shortcuts alone, including dialogs opened without moving focus.
  const onArrow = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (count < 2 || event.defaultPrevented || event.isComposing ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const root = deck.current;
    if (!root || drag.current || getComputedStyle(root).visibility !== 'visible') return;
    if (event.target !== document.body && event.target !== document.documentElement &&
        !(event.target instanceof Node && root.contains(event.target))) return;
    const overlays = document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"]');
    if (Array.from(overlays).some(el => el.checkVisibility({ visibilityProperty: true }))) return;
    event.preventDefault();
    turn(event.key === 'ArrowLeft' ? -1 : 1);
  });
  useEffect(() => {
    window.addEventListener('keydown', onArrow);
    return () => window.removeEventListener('keydown', onArrow);
  }, []);

  function release(card: HTMLElement, offset: number, releasedAt?: number) {
    const point = drag.current;
    if (!point) return;
    drag.current = null;
    card.style.removeProperty('transform');
    card.removeAttribute('data-dragging');
    if (card.hasPointerCapture(point.id)) card.releasePointerCapture(point.id);
    const distance = Math.abs(offset);
    if (releasedAt === undefined) return;
    const speed = distance / Math.max(1, releasedAt - point.start);
    if (distance > card.offsetWidth * .17 || (distance > 32 && speed > .55)) {
      turn(offset < 0 ? 1 : -1, offset);
    }
  }

  return <div ref={deck} className="quick-deck guidance-stack" role="region" aria-label="Quick tips" aria-roledescription="carousel"
    onKeyDown={event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        hideStack();
      }
    }}>
    <span className="quick-announcement" aria-live="polite" aria-atomic="true">
      {index + 1} of {count}. {front.title}. {front.body}
    </span>
    {tips.map((tip, i) => {
      const depth = (i - index + count) % count;
      const top = depth === 0;
      return <article key={tip.id} className={`quick-card tone-${tip.tone}`} data-depth={Math.min(depth, 3)}
        data-testid={top ? 'guidance-card-' + tip.id : undefined}
        inert={!top} aria-hidden={!top} tabIndex={-1} aria-label={`Tip ${i + 1} of ${count}`}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0 || count < 2 || (event.target as Element).closest('button')) return;
          const card = event.currentTarget;
          card.getAnimations().forEach(animation => animation.cancel());
          card.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, start: event.timeStamp };
        }}
        onPointerMove={event => {
          const point = drag.current;
          if (!point || event.pointerId !== point.id) return;
          const dx = event.clientX - point.x;
          const card = event.currentTarget;
          if (!card.dataset.dragging && Math.abs(event.clientY - point.y) > Math.max(8, Math.abs(dx))) {
            release(card, 0);
          } else if (Math.abs(dx) > 4 || card.dataset.dragging) {
            card.dataset.dragging = 'true';
            if (!reduce) card.style.transform = `translateX(${dx}px)`;
          }
        }}
        onPointerUp={event => {
          if (drag.current?.id === event.pointerId) release(event.currentTarget, event.clientX - drag.current.x, event.timeStamp);
        }}
        onPointerCancel={event => {
          if (drag.current?.id === event.pointerId) release(event.currentTarget, 0);
        }}
        onLostPointerCapture={event => {
          if (drag.current?.id === event.pointerId) release(event.currentTarget, 0);
        }}>
        <div className="quick-art">
          <GuidanceInk tone={tip.tone} active={top && !waitingForHome} deck />
          <GuidanceGraphic id={tip.graphicId} />
        </div>
        <div className="quick-content">
          <div className="guidance-eyebrow">
            <svg className="quick-bulb" width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 17c0-3-3.1-3.8-3.1-8a6.1 6.1 0 0 1 12.2 0c0 4.2-3.1 5-3.1 8Z" fill="currentColor" fillOpacity=".18" />
              <path d="m10 10 2 2 2-2m-2 2v5m-2 3h4m-3 2h2M2 9h1m18 0h1M3 3l1 1m16 0 1-1" />
            </svg>
            {tip.eyebrow}
          </div>
          <h3 className="guidance-title">{tip.title}</h3>
          <p className="guidance-text">{tip.body}</p>
        </div>
        <button type="button" className="guidance-close-btn" data-control="dismiss"
          title={count > 1 && !skipTips ? 'Send tip to back' : 'Close quick tips'}
          aria-label={skipTips ? 'Close quick tips' : 'Dismiss tip'} onClick={() => count > 1 && !skipTips ? turn(1) : hideStack()}>
          <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.7"
            strokeLinecap="round" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" /></svg>
        </button>
      </article>;
    })}
    {count > 1 && <div className={`quick-pager tone-${front.tone}`} role="group" aria-label="Choose a tip">
      <button type="button" aria-label="Previous tip" aria-keyshortcuts="ArrowLeft"
        data-control="previous" onClick={() => turn(-1)}><Chevron back /></button>
      {tips.map((entry, j) => <button key={entry.id} type="button" className="quick-dot"
        aria-label={`Tip ${j + 1}: ${entry.title}`} data-control={`dot-${j}`} aria-current={index === j ? 'true' : undefined}
        onClick={() => turn(j - index, 0, 'jump')} />)}
      <button type="button" className="quick-next" aria-label="Next tip" aria-keyshortcuts="ArrowRight" data-control="next" onClick={() => turn(1)}>
        <span>Next tip</span><Chevron />
      </button>
    </div>}
    <label className={`quick-opt-out tone-${front.tone}`}>
      <input type="checkbox" checked={skipTips} onChange={event => setSkipTips(event.target.checked)} />
      Don’t show tips next time
    </label>
  </div>;
}
