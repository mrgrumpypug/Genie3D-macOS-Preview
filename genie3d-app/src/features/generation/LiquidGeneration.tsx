import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion, type MotionValue } from 'framer-motion';
import { ProgressOverlay } from '../../components/ProgressOverlay';
import { createLiquidScene, type LiquidTarget } from './liquidScene';
import { smooth } from './liquidField';
import './liquidGeneration.css';

interface Props {
  opacity: MotionValue<number>;
  jobId?: string;
  target?: LiquidTarget;
  onFinish: () => void;
  onFirstFrame: () => void;
  onProgressChange: (progress: number) => void;
}

export function LiquidGeneration({ opacity, jobId, target, onFinish, onFirstFrame, onProgressChange }: Props) {
  const stage = useRef<HTMLDivElement>(null);
  const result = useRef<LiquidTarget | undefined>(undefined);
  const reduced = useReducedMotion();
  const [fallback, setFallback] = useState(false);
  const [painted, setPainted] = useState(false);

  useLayoutEffect(() => { result.current = target; }, [target]);
  useEffect(() => {
    const host = stage.current!;
    const layer = host.parentElement!;
    let scene: ReturnType<typeof createLiquidScene> | undefined;
    let frame = 0, firstPaint = 0, time = 0, last = -1, reveal = -1, inset = 132;
    let dirty = true;
    const observer = new ResizeObserver(() => { dirty = true; });
    observer.observe(host);
    const fail = (error: unknown) => {
      console.warn('Generation animation unavailable', error);
      observer.disconnect();
      cancelAnimationFrame(frame);
      setFallback(true);
      onFirstFrame();
    };
    function tick(now: number) {
      frame = requestAnimationFrame(tick);
      if (document.hidden || !scene) return;
      // The job can last minutes. Don't spend a display's full refresh rate
      // polygonizing the decorative layer alongside local inference.
      if (now - last < 1000 / 30 - 1 && !dirty) return;
      try {
        // A cold GLB decode or shader compile can block a frame. Never
        // skip the actual morph to catch up with the wall clock.
        if (last >= 0) time += Math.min(.08, (now - last) / 1000);
        if (result.current && reveal < 0) {
          if (!reduced) scene.prepare(result.current);
          reveal = time;
        }
        const elapsed = reveal < 0 ? 0 : time - reveal;
        const fade = reduced ? smooth(elapsed / .22) : smooth((elapsed - 1.4) / .65);
        if (fade === 1) {
          cancelAnimationFrame(frame);
          onFinish();
          return;
        }
        opacity.set(1 - fade);
        const drawer = layer.querySelector<HTMLElement>('.liquid-progress');
        const nextInset = drawer && reveal < 0 ? drawer.offsetHeight + 20 : inset;
        if (reduced && !dirty && inset === nextInset) {
          last = now;
          return;
        }
        inset = nextInset;
        if (last < 0) firstPaint = requestAnimationFrame(() => {
          setPainted(true);
          onFirstFrame();
        });
        last = now;
        dirty = false;
        scene.draw(reduced ? 0 : time, elapsed, inset);
      } catch (error) { fail(error); }
    }
    try {
      scene = createLiquidScene(host);
      host.querySelector('canvas')!.addEventListener('webglcontextlost', fail);
      frame = requestAnimationFrame(tick);
    } catch (error) { fail(error); }
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(firstPaint);
      observer.disconnect();
      host.querySelector('canvas')?.removeEventListener('webglcontextlost', fail);
      scene?.dispose();
      opacity.set(1);
    };
  }, [opacity, onFirstFrame, onFinish, reduced]);

  useEffect(() => {
    if (target && fallback) onFinish();
  }, [target, fallback, onFinish]);

  return <motion.div className="liquid-generation"
    initial={false} animate={{ opacity: painted || fallback ? 1 : 0 }} transition={{ duration: reduced ? .15 : .55 }}>
    <motion.div className="liquid-layer" style={{ opacity }}>
      <div className="liquid-stage" ref={stage} aria-hidden="true" />
      {fallback && <div className="liquid-fallback" aria-hidden="true" />}
      <AnimatePresence>
        {jobId && <ProgressOverlay key={jobId} jobId={jobId} compact
          onComplete={() => { /* Session observer owns terminal handoff. */ }}
          onError={() => { /* Keep the execution lease during reconnect. */ }}
          onProgressChange={onProgressChange} />}
      </AnimatePresence>
    </motion.div>
  </motion.div>;
}
