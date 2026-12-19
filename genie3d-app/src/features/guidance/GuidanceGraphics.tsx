import React from 'react';
import type { GuidanceGraphicId } from './types';

/**
 * Tiny monochrome white-and-dark circular countdown timer for `timed_serious` cards.
 * Ensures the user has time to read critical messages before confirming.
 */
export const MonochromeCountdownRing: React.FC<{
  remainingSeconds: number;
  totalSeconds: number;
}> = ({ remainingSeconds, totalSeconds }) => {
  const safeTotal = Math.max(1, totalSeconds);
  const clamped = Math.max(0, Math.min(safeTotal, remainingSeconds));
  const progress = clamped / safeTotal;
  const radius = 8.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - progress);

  return (
    <span
      className="guidance-countdown-ring"
      aria-label={clamped > 0 ? `${Math.ceil(clamped)} seconds remaining` : 'Ready'}
      data-testid="guidance-countdown-ring"
    >
      <svg width="22" height="22" viewBox="0 0 22 22">
        <circle
          cx="11"
          cy="11"
          r={radius}
          fill="#0B0F17"
          stroke="rgba(255,255,255,0.22)"
          strokeWidth="2"
        />
        <circle
          cx="11"
          cy="11"
          r={radius}
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 11 11)"
        />
      </svg>
      <span className="guidance-countdown-num">{Math.ceil(clamped)}</span>
    </span>
  );
};

/** Offline artwork from scripts/design/render_guidance.mjs and render_quick_tips.mjs. */
export function GuidanceGraphic({ id }: { id: GuidanceGraphicId }) {
  return <img className="guidance-art" src={`/guidance/${id}.webp`} alt="" draggable={false} />;
}
