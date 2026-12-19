import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useReducedMotion } from 'framer-motion';
import { QuickTipDeck } from './QuickTipDeck';
import { GuidanceInk } from './GuidanceInk';
import { watchTourAction } from './tourActions';
import type { GuidanceAnchorSide, GuidanceCardSpec } from './types';
import { GuidanceGraphic, MonochromeCountdownRing } from './GuidanceGraphics';
import './guidanceCards.css';
import './guidedTour.css';

type FloatingGuidanceCardProps = {
  spec: GuidanceCardSpec;
  upcomingSteps?: GuidanceCardSpec[];
  waitingForHome?: boolean;
  motionLoopsEnabled?: boolean;
  sidebarOpen?: boolean;
  onSecondary?: () => void;
  onPrevious?: () => void;
  onDismiss?: (dontShowAgain: boolean) => void;
  /** Render inline inside a showcase gallery instead of a fixed portal. */
  inline?: boolean;
} & (
  | { tips: GuidanceCardSpec[]; onPrimary?: never }
  | { tips?: never; onPrimary: (dontShowAgain: boolean) => void }
);

interface Coords {
  top: number;
  left: number;
  target?: DOMRect;
}

interface WorkspaceBounds {
  topBound: number;
  bottomBound: number;
  leftBound: number;
  rightBound: number;
}

function getWorkspaceBounds(sidebarOpen: boolean): WorkspaceBounds {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const titleEl = document.querySelector<HTMLElement>('.titlebar-container');
  const statusEl = document.querySelector<HTMLElement>('[data-guide-anchor="status-bar"]');
  const sidebarEl = sidebarOpen
    ? document.querySelector<HTMLElement>('[data-guide-anchor="project-hub-panel"]')
    : null;

  const titleBottom = titleEl ? titleEl.getBoundingClientRect().bottom : 38;
  const statusTop = statusEl ? statusEl.getBoundingClientRect().top : vh - 26;
  const sidebarRight = sidebarEl ? Math.max(0, sidebarEl.getBoundingClientRect().right) : 0;

  return {
    topBound: Math.max(12, Math.round(titleBottom) + 12),
    bottomBound: Math.min(vh - 12, Math.round(statusTop) - 12),
    leftBound: Math.max(12, Math.round(sidebarRight) + 16),
    rightBound: vw - 12,
  };
}

function computeAnchoredPosition(
  anchorRect: DOMRect,
  cardWidth: number,
  cardHeight: number,
  preferredSide: GuidanceAnchorSide,
  align: 'start' | 'center' | 'end',
  offset: number,
  bounds: WorkspaceBounds
): Coords {
  const fits = (side: GuidanceAnchorSide) => {
    if (side === 'right') return anchorRect.right + offset + cardWidth <= bounds.rightBound;
    if (side === 'left') return anchorRect.left - offset - cardWidth >= bounds.leftBound;
    if (side === 'bottom') return anchorRect.bottom + offset + cardHeight <= bounds.bottomBound;
    return anchorRect.top - offset - cardHeight >= bounds.topBound;
  };

  let side = preferredSide;
  if (!fits(side)) {
    const order: GuidanceAnchorSide[] =
      preferredSide === 'right'
        ? ['right', 'left', 'bottom', 'top']
        : preferredSide === 'left'
        ? ['left', 'right', 'bottom', 'top']
        : preferredSide === 'bottom'
        ? ['bottom', 'top', 'right', 'left']
        : ['top', 'bottom', 'right', 'left'];
    side = order.find(fits) ?? preferredSide;
  }

  let top = 0;
  let left = 0;

  if (side === 'right' || side === 'left') {
    left = side === 'right' ? anchorRect.right + offset : anchorRect.left - offset - cardWidth;
    if (align === 'start') top = anchorRect.top;
    else if (align === 'end') top = anchorRect.bottom - cardHeight;
    else top = anchorRect.top + anchorRect.height / 2 - cardHeight / 2;
  } else {
    top = side === 'bottom' ? anchorRect.bottom + offset : anchorRect.top - offset - cardHeight;
    if (align === 'start') left = anchorRect.left;
    else if (align === 'end') left = anchorRect.right - cardWidth;
    else left = anchorRect.left + anchorRect.width / 2 - cardWidth / 2;
  }

  return {
    left: Math.max(bounds.leftBound, Math.min(bounds.rightBound - cardWidth, Math.round(left))),
    top: Math.max(bounds.topBound, Math.min(bounds.bottomBound - cardHeight, Math.round(top))),
  };
}

export const FloatingGuidanceCard: React.FC<FloatingGuidanceCardProps> = ({
  spec,
  upcomingSteps,
  tips,
  waitingForHome = false,
  motionLoopsEnabled = true,
  sidebarOpen = false,
  onPrimary,
  onSecondary,
  onPrevious,
  onDismiss,
  inline = false,
}) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const reduceMotion = useReducedMotion();
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  const [coords, setCoords] = useState<Coords | null>(null);
  const [bannerCompact, setBannerCompact] = useState(false);
  const tour = !inline && spec.stepIndex !== undefined;
  const homeTour = tour && spec.surface === 'drop';
  const isDeck = Boolean(tips);
  const [anchorFound, setAnchorFound] = useState(spec.placement.kind === 'banner' || inline);

  const totalTimer = spec.dismissMode === 'timed_serious' ? Math.max(1, spec.timerSeconds ?? 4) : 0;
  const [remainingSeconds, setRemainingSeconds] = useState(totalTimer);

  useEffect(() => {
    setDontShowAgain(false);
    setVideoFailed(false);
    setRemainingSeconds(totalTimer);
  }, [spec.id, totalTimer]);

  useEffect(() => {
    if (totalTimer <= 0) return;
    const started = performance.now();
    const interval = window.setInterval(() => {
      const elapsed = (performance.now() - started) / 1000;
      const next = Math.max(0, totalTimer - elapsed);
      setRemainingSeconds(next);
      if (next <= 0) {
        window.clearInterval(interval);
      }
    }, 80);
    return () => window.clearInterval(interval);
  }, [spec.id, totalTimer]);

  useLayoutEffect(() => {
    if (inline) {
      setAnchorFound(true);
      setCoords(null);
      setBannerCompact(false);
      return;
    }

    let rafId = 0;

    const update = () => {
      const card = cardRef.current;
      if (!card) return;
      const bounds = getWorkspaceBounds(sidebarOpen);
      const anchor = spec.placement.kind === 'anchored'
        ? document.querySelector<HTMLElement>(`[data-guide-anchor="${spec.placement.anchorId}"]`)
        : null;
      const target = tour ? anchor?.getBoundingClientRect() : undefined;

      if (spec.placement.kind === 'anchored' && !homeTour) {
        const { anchorId, preferredSide = 'bottom', align = 'center', offset = 12 } = spec.placement;
        // The rail floats outside its full-width layout wrapper.
        const anchorRect = target ?? (anchorId === 'modeling-rail' ? anchor?.querySelector('button') : anchor)?.getBoundingClientRect();
        if (!anchorRect || (!anchorRect.width && !anchorRect.height)) {
          // Lazy viewport tools can mount after the card. Never hide the tour's only Next button.
          setAnchorFound(spec.stepIndex !== undefined);
          setCoords({ top: bounds.topBound, left: Math.max(12, bounds.rightBound - card.offsetWidth) });
          return;
        }
        const cardRect = card.getBoundingClientRect();
        const next = computeAnchoredPosition(
          anchorRect,
          cardRect.width || 300,
          cardRect.height || 260,
          preferredSide,
          align,
          offset,
          bounds
        );
        // Keep the entire tool dock, brush controls, view presets and demo exit usable.
        if (tour) {
          const rail = document.querySelector('.floating-tool-dock')?.getBoundingClientRect();
          if (rail && anchorRect.left < window.innerWidth / 2) {
            next.left = Math.max(bounds.leftBound, rail.right + 16);
          }
        }
        const obstacles = tour
          ? ['[data-guide-anchor="modeling-context"]', '[data-guide-anchor="viewport-quick-controls"]', '.tutorial-reference-pill']
          : [anchorId === 'modeling-rail' ? '[data-guide-anchor="viewport-quick-controls"]' : '.tutorial-reference-pill'];
        for (const selector of obstacles) {
          const obstacle = document.querySelector(selector)?.getBoundingClientRect();
          if (obstacle && next.left < obstacle.right && next.left + cardRect.width > obstacle.left &&
              next.top < obstacle.bottom + 12 && next.top + cardRect.height > obstacle.top &&
              obstacle.bottom + 12 + cardRect.height <= bounds.bottomBound) {
            next.top = obstacle.bottom + 12;
          }
        }
        setBannerCompact(false);
        setAnchorFound(true);
        setCoords({ ...next, target });
        return;
      }

      // Banner placement: keep centered in open workspace whitespace (never clip Omnibox/Phone/StatusBar)
      const pos = spec.placement.kind === 'banner' ? spec.placement.position : 'bottom';
      if (pos === 'center') {
        setBannerCompact(false);
        setAnchorFound(true);
        setCoords(null);
        return;
      }

      const omniboxEl = document.querySelector<HTMLElement>('[data-guide-anchor="omnibox"]');
      const phoneEl = document.querySelector<HTMLElement>('[data-guide-anchor="phone-pairing"]');
      const wordmarkEl = document.querySelector<HTMLElement>('[data-guide-anchor="wordmark"]');

      const lowestObstacleBottom = Math.max(
        omniboxEl ? omniboxEl.getBoundingClientRect().bottom : 0,
        phoneEl ? phoneEl.getBoundingClientRect().bottom : 0
      );
      // The title wrapper slides up and the wordmark scales during startup.
      // Measure the wrapper's resting slot so even an instant deck stays put.
      const titleSlot = isDeck || homeTour ? wordmarkEl?.parentElement : null;
      const highestObstacleTop = titleSlot?.offsetParent
        ? titleSlot.offsetParent.getBoundingClientRect().top + titleSlot.offsetTop
        : (wordmarkEl ?? omniboxEl)?.getBoundingClientRect().top ?? bounds.bottomBound;

      const availableBottomH =
        lowestObstacleBottom > 0 ? bounds.bottomBound - (lowestObstacleBottom + 14) : bounds.bottomBound - bounds.topBound;
      const availableTopH =
        highestObstacleTop < bounds.bottomBound ? highestObstacleTop - 14 - bounds.topBound : bounds.bottomBound - bounds.topBound;

      // Keep Home instructions outside the whole composer, including Modes and phone pairing.
      const room = Math.max(availableTopH, availableBottomH);
      const shouldCompact = isDeck ? room < 206 : homeTour ? room < 186 :
        window.innerWidth >= 520 && room < 330 && !spec.toggles?.length;
      if (shouldCompact !== bannerCompact) {
        setBannerCompact(shouldCompact);
        return;
      }
      const preferTop = pos === 'top';
      const useTop = preferTop
        ? availableTopH >= card.offsetHeight || availableTopH > availableBottomH
        : availableBottomH < card.offsetHeight && availableTopH > availableBottomH;

      const cardRect = card.getBoundingClientRect();
      const cardW = cardRect.width || (shouldCompact ? 480 : 324);
      const cardH = cardRect.height || (shouldCompact ? 90 : 220);

      const availW = Math.max(200, bounds.rightBound - bounds.leftBound);
      const left = Math.max(
        bounds.leftBound,
        Math.min(bounds.rightBound - cardW, Math.round(bounds.leftBound + (availW - cardW) / 2))
      );

      let top: number;
      if (useTop) {
        const bandTop = bounds.topBound;
        const bandBottom = Math.max(bandTop + cardH, highestObstacleTop - 14);
        top = Math.round(bandTop + Math.max(0, (bandBottom - bandTop - cardH) / 2));
      } else {
        const bandTop = lowestObstacleBottom > 0 ? lowestObstacleBottom + 14 : bounds.bottomBound - cardH;
        const bandBottom = bounds.bottomBound;
        top = Math.round(bandTop + Math.max(0, (bandBottom - bandTop - cardH) / 2));
        top = Math.min(bounds.bottomBound - cardH, Math.max(bounds.topBound, top));
      }

      setAnchorFound(true);
      setCoords({ top, left, target });
    };

    update();
    const scheduleUpdate = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(update);
    };

    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleUpdate) : null;
    let mountObserver: MutationObserver | undefined;
    let stopWatchingAction: (() => void) | undefined;
    // The viewport scales in. ResizeObserver alone misses transforms applied
    // to the ancestors of a button while its own box size stays constant.
    const motionObserver = tour ? new MutationObserver(scheduleUpdate) : undefined;
    if (spec.placement.kind === 'anchored') {
      const selector = `[data-guide-anchor="${spec.placement.anchorId}"]`;
      const attach = () => {
        const target = document.querySelector(selector);
        if (!target) return false;
        observer?.observe(target);
        if (motionObserver) {
          stopWatchingAction = watchTourAction(spec, target);
          for (let node: Element | null = target; node; node = node.parentElement) {
            motionObserver.observe(node, { attributes: true, attributeFilter: ['style', 'class'] });
          }
          document.querySelectorAll('[data-guide-anchor="modeling-context"], [data-guide-anchor="viewport-quick-controls"], .tutorial-reference-pill')
            .forEach(element => observer?.observe(element));
        }
        return true;
      };
      if (!attach()) {
        mountObserver = new MutationObserver(() => {
          if (!attach()) return;
          mountObserver?.disconnect();
          scheduleUpdate();
        });
        mountObserver.observe(document.body, { childList: true, subtree: true });
      }
    }
    if (cardRef.current && observer) observer.observe(cardRef.current);
    if ((spec.placement.kind === 'banner' || homeTour) && observer) {
      document.querySelectorAll('[data-guide-anchor="omnibox"], [data-guide-anchor="phone-pairing"], [data-guide-anchor="wordmark"]')
        .forEach(element => observer.observe(element));
    }

    window.addEventListener('resize', scheduleUpdate);
    window.addEventListener('scroll', scheduleUpdate, true);
    return () => {
      cancelAnimationFrame(rafId);
      observer?.disconnect();
      mountObserver?.disconnect();
      motionObserver?.disconnect();
      stopWatchingAction?.();
      window.removeEventListener('resize', scheduleUpdate);
      window.removeEventListener('scroll', scheduleUpdate, true);
    };
  }, [inline, spec, sidebarOpen, bannerCompact, isDeck, homeTour, tour]);

  const isSeriousLocked = spec.dismissMode === 'timed_serious' && remainingSeconds > 0.05;
  const showBackdrop =
    !inline &&
    (spec.dismissMode === 'timed_serious' ||
      (spec.placement.kind === 'banner' && Boolean(spec.placement.backdrop)));

  const placementClass =
    inline
      ? ''
      : spec.placement.kind === 'banner'
      ? `banner-${spec.placement.position}`
      : 'is-anchored';

  const cardStyle: React.CSSProperties | undefined = inline
    ? { position: 'relative', zIndex: 1 }
    : coords
    ? {
        top: coords.top,
        left: coords.left,
        bottom: 'auto',
        transform: 'none',
        visibility: anchorFound ? 'visible' : 'hidden',
      }
    : spec.placement.kind === 'anchored'
    ? { top: 80, left: 80, visibility: anchorFound ? 'visible' : 'hidden' }
    : undefined;

  const canCloseX = spec.dismissMode !== 'timed_serious' && Boolean(onDismiss);
  if (tips) return createPortal(
    <div ref={cardRef} className={`guidance-deck${bannerCompact ? ' is-tight' : ''}`} style={cardStyle}
      data-waiting-for-home={waitingForHome || undefined}>
      <QuickTipDeck tips={tips} waitingForHome={waitingForHome} />
    </div>, document.body);
  const showVideo = spec.variant === 'video' && Boolean(spec.videoSrc) && motionLoopsEnabled && !reduceMotion && !videoFailed;

  const card = (
      <div
        ref={tour ? undefined : cardRef}
        role={spec.dismissMode === 'timed_serious' ? 'alertdialog' : 'dialog'}
        aria-label={spec.title}
        data-testid={`guidance-card-${spec.id}`}
        data-depth={tour ? 0 : undefined}
        className={`guidance-card is-${spec.size} ${tour
          ? `is-tour tone-${spec.tone}${bannerCompact ? ' is-tight' : ''}`
          : placementClass + (bannerCompact ? ' is-banner-compact' : '')}`}
        style={tour ? undefined : cardStyle}
      >
        <div className={`guidance-hero ratio-${spec.ratio} tone-${spec.tone}`}>
          {!showVideo && <GuidanceInk tone={spec.tone} active={anchorFound && !inline} />}
          {showVideo ? (
            <video
              className="guidance-hero-video"
              src={spec.videoSrc}
              autoPlay
              loop
              muted
              playsInline
              onError={() => setVideoFailed(true)}
            />
          ) : spec.imageSrc ? (
            <img
              className="guidance-hero-image"
              src={spec.imageSrc}
              alt={spec.title}
            />
          ) : (
            <GuidanceGraphic key={spec.graphicId} id={spec.graphicId} />
          )}

          {showVideo && (
            <span className="guidance-video-badge">
              Loop
            </span>
          )}


          {canCloseX && (
            <button
              type="button"
              className="guidance-close-btn"
              aria-label="Dismiss message"
              onClick={() => onDismiss?.(dontShowAgain)}
            >
              ×
            </button>
          )}
        </div>

        <div className="guidance-body">
          <div className="guidance-copy-col" aria-live={tour ? 'polite' : undefined} aria-atomic={tour || undefined}>
            {(spec.eyebrow || (spec.stepIndex !== undefined && spec.stepTotal)) && (
              <div className="guidance-eyebrow">
                {spec.eyebrow || `Step ${(spec.stepIndex ?? 0) + 1} of ${spec.stepTotal}`}
                {tour && spec.stepTotal && (
                  <div className="guidance-steps" aria-hidden="true">
                    {Array.from({ length: spec.stepTotal }, (_, step) =>
                      <span key={step} data-current={step === spec.stepIndex} data-complete={step < spec.stepIndex!} />)}
                  </div>
                )}
              </div>
            )}

            <h3 key={spec.id} className="guidance-title">{spec.title}</h3>
            <p key={`body-${spec.id}`} className="guidance-text">{spec.body}</p>

            {spec.toggles && spec.toggles.length > 0 && (
              <div className="guidance-toggle-list">
                {spec.toggles.map((toggle) => (
                  <div key={toggle.id} className="guidance-toggle-row">
                    <div className="guidance-toggle-copy">
                      <span className="guidance-toggle-label">{toggle.label}</span>
                      {toggle.description && (
                        <span className="guidance-toggle-desc">{toggle.description}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={toggle.checked}
                      aria-label={toggle.label}
                      className={`guidance-switch ${toggle.checked ? 'is-on' : ''}`}
                      onClick={() => toggle.onChange(!toggle.checked)}
                    >
                      <span className="guidance-switch-knob" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {spec.dismissMode === 'dont_show_again' && (
              <label className="guidance-dont-show">
                <input
                  type="checkbox"
                  checked={dontShowAgain}
                  onChange={(e) => setDontShowAgain(e.target.checked)}
                />
                <span>Don&apos;t show this message again</span>
              </label>
            )}
          </div>

          <div className="guidance-actions">
            {spec.secondaryLabel && onSecondary && (
              <button
                type="button"
                className="guidance-secondary-btn"
                onClick={onSecondary}
              >
                {spec.secondaryLabel}
              </button>
            )}
            {onPrevious && (
              <button type="button" className="tour-back" onClick={onPrevious}>Back</button>
            )}
            <button
              type="button"
              className="guidance-primary-btn"
              disabled={isSeriousLocked}
              onClick={() => onPrimary(dontShowAgain)}
            >
              {spec.dismissMode === 'timed_serious' && (
                <MonochromeCountdownRing
                  remainingSeconds={remainingSeconds}
                  totalSeconds={totalTimer}
                />
              )}
              <span>{spec.primaryLabel}</span>
              {tour && <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7">
                <path d={spec.stepIndex === (spec.stepTotal ?? 0) - 1 ? 'm3 8 3 3 7-7' : 'M3 8h10M8 3l5 5-5 5'} />
              </svg>}
            </button>
          </div>
        </div>
      </div>
  );

  const highlight = tour && coords?.target;
  const cardNode = (
    <>
      {showBackdrop && <div className="guidance-backdrop" aria-hidden="true" />}
      {highlight && highlight.width > 0 && highlight.height > 0 && spec.placement.kind === 'anchored' && (
        <div key={spec.id} className={`tour-highlight tone-${spec.tone}`} aria-hidden="true"
          data-target={spec.placement.anchorId}
          data-side={coords.top >= highlight.bottom ? 'bottom' : coords.left >= highlight.right ? 'right' : 'top'}
          style={{ top: highlight.top, left: highlight.left, width: highlight.width, height: highlight.height }} />
      )}
      {tour ? (
        <div ref={cardRef} style={cardStyle}
          className={`guidance-stack tour-stack tour-${spec.surface}${bannerCompact ? ' is-tight' : ''}`}>
          {upcomingSteps?.map((step, index) => (
            <div key={step.id} className={`tour-layer tone-${step.tone}`} data-depth={index + 1} aria-hidden="true">
              <GuidanceInk tone={step.tone} active={false} />
            </div>
          ))}
          <button type="button" className="tour-side-arrow" aria-label="Previous step"
            disabled={!onPrevious} onClick={onPrevious}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
              stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7">
              <path d="m10 3.5-4.5 4.5 4.5 4.5" />
            </svg>
          </button>
          {card}
          <button type="button" className="tour-side-arrow"
            aria-label={spec.stepIndex === (spec.stepTotal ?? 0) - 1 ? 'Finish guided tour' : 'Next step'}
            disabled={isSeriousLocked} onClick={() => onPrimary(dontShowAgain)}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
              stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7">
              <path d="m6 3.5 4.5 4.5L6 12.5" />
            </svg>
          </button>
        </div>
      ) : card}
    </>
  );

  if (inline || typeof document === 'undefined') {
    return cardNode;
  }

  return createPortal(cardNode, document.body);
};
