import { useState, useLayoutEffect, useCallback } from 'react';
import { useMotionValue } from 'framer-motion';
import type { LiquidTarget } from './liquidScene';

interface Transition {
  session: string;
  job: string;
  target?: LiquidTarget;
}

// Admission briefly reports "queued" even when nothing else is running.
// Keep the original review mounted and inert until the first frame is painted.
// A sustained queue wait still gets the normal hold screen and no WebGL work.
export function useReviewFade(session: string, view: string, queued: boolean, enabled: boolean) {
  const [review, setReview] = useState<{ session: string; view: string } | null>(null);
  const release = useCallback(() => setReview(null), []);
  useLayoutEffect(() => {
    if (view === 'segment' || view === 'multi') setReview({ session, view });
    else if (view !== 'generating' || !enabled) release();
    else if (queued) {
      const timer = window.setTimeout(release, 450);
      return () => clearTimeout(timer);
    }
  }, [session, view, queued, enabled, release]);
  const holding = enabled && view === 'generating' && review?.session === session;
  return { view: holding ? review.view : view, holding, release };
}

// Arm only while watching this job. Opening a saved model, switching tabs,
// cancelling, and in-place regeneration must never replay a previous reveal.
export function useLiquidTransition(session: string, job: string | undefined, generating: boolean, viewport: boolean) {
  const opacity = useMotionValue(1);
  const [transition, setTransition] = useState<Transition | null>(null);
  const revealing = Boolean(viewport && job && transition?.job === job && transition.session === session);
  useLayoutEffect(() => {
    if (generating && job) setTransition({ session, job });
    else if (!revealing) setTransition(null);
  }, [generating, job, session, revealing]);
  const finish = useCallback(() => setTransition(null), []);
  const ready = useCallback((target: LiquidTarget | null) => {
    setTransition(current => current?.session === session && current.job === job
      ? target && { ...current, target } : current);
  }, [job, session]);

  return { opacity, visible: generating || revealing, revealing, ready: revealing ? ready : undefined,
    target: revealing ? transition?.target : undefined, finish };
}
