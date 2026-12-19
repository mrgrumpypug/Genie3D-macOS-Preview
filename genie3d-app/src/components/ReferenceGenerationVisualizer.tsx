import { useEffect, useRef } from 'react';
import type { ReferenceProgress } from './useReferenceProgress';
import './ReferenceGenerationVisualizer.css';

export function ReferenceGenerationVisualizer({ progress, compact = false }: { model?: string; label?: string; progress?: ReferenceProgress; compact?: boolean } = {}) {
  const percent = progress?.percent ?? null;
  const progressText = percent === null ? (progress?.stage ?? 'Preparing image')
    : `About ${percent}% complete · ${progress?.stage ?? 'Generating image'}`;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const mouseRef = useRef<{ x: number; y: number; active: boolean }>({
    x: -1000,
    y: -1000,
    active: false,
  });

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (compact) return;
    const rect = e.currentTarget.getBoundingClientRect();
    mouseRef.current.x = e.clientX - rect.left;
    mouseRef.current.y = e.clientY - rect.top;
    mouseRef.current.active = true;
  };

  const handleMouseLeave = () => {
    mouseRef.current.active = false;
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    let frame = 0;
    let width = 1, height = 1;
    let currentMouseX = -1000;
    let currentMouseY = -1000;
    let mouseStrength = 0;
    const motion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false, addEventListener: () => {}, removeEventListener: () => {} };

    const paint = (time: number) => {
      if (!compact && mouseRef.current.active) {
        currentMouseX += (mouseRef.current.x - currentMouseX) * 0.16;
        currentMouseY += (mouseRef.current.y - currentMouseY) * 0.16;
        mouseStrength += (1 - mouseStrength) * 0.12;
      } else {
        mouseStrength += (0 - mouseStrength) * 0.06;
      }

      ctx.fillStyle = motion.matches ? '#050508' : 'rgba(5, 5, 8, 0.26)';
      ctx.fillRect(0, 0, width, height);

      if (!compact && mouseStrength > 0.01) {
        const spotGrad = ctx.createRadialGradient(
          currentMouseX, currentMouseY, 0,
          currentMouseX, currentMouseY, 210
        );
        spotGrad.addColorStop(0, `rgba(59, 130, 246, ${0.14 * mouseStrength})`);
        spotGrad.addColorStop(0.45, `rgba(139, 92, 246, ${0.06 * mouseStrength})`);
        spotGrad.addColorStop(1, 'transparent');
        ctx.fillStyle = spotGrad;
        ctx.fillRect(0, 0, width, height);
      }

      const spacing = compact
        ? Math.max(8, Math.sqrt((width * height) / 48))
        : Math.max(16, Math.sqrt((width * height) / 3000));
      const t = motion.matches ? 0 : time * 0.001;
      const spotRadius = 210;
      const freqScale = compact ? 3.2 : 1;

      const orbitX = width * 0.5 + Math.sin(t * 0.6) * (width * 0.25);
      const orbitY = height * 0.5 + Math.cos(t * 0.5) * (height * 0.25);

      for (let y = spacing * 0.5; y < height; y += spacing) {
        for (let x = spacing * 0.5; x < width; x += spacing) {
          // Multi-harmonic wave superposition for organic variance
          const w1 = Math.sin((x * 0.7 + y * 0.4) * 0.016 * freqScale + t * 1.5);
          const w2 = Math.cos((x * 0.4 - y * 0.8) * 0.019 * freqScale - t * 1.1);
          const distOrbit = Math.hypot(x - orbitX, y - orbitY);
          const w3 = Math.sin(distOrbit * 0.018 * freqScale - t * 2.0);
          const globalBreathe = 0.5 + 0.5 * Math.sin(t * 0.75 + (x * 0.004 - y * 0.003) * freqScale);
          const noise = Math.sin(x * 12.9898 + y * 78.233) * 0.5 + 0.5;

          const wave = (w1 * 0.42 + w2 * 0.36 + w3 * 0.32) * (0.65 + 0.35 * globalBreathe);
          const waveFactor = (wave + 1) * 0.5;

          // Interactive spotlight calculation
          let spotlight = 0;
          if (!compact && mouseStrength > 0.01) {
            const dMouse = Math.hypot(x - currentMouseX, y - currentMouseY);
            if (dMouse < spotRadius) {
              const norm = 1 - dMouse / spotRadius;
              spotlight = norm * norm * mouseStrength;
            }
          }

          // Dynamic cube sizing with peaks and delicate troughs
          const sizeCurve = Math.pow(waveFactor, 1.5);
          const baseSize = spacing * (0.08 + sizeCurve * 0.55 + noise * 0.08);
          const size = Math.min(spacing * 0.92, baseSize + spotlight * spacing * 0.32);

          // Color palette with spotlight shift
          const baseHue = 225 + wave * 38 + Math.sin(t * 0.5) * 15;
          const hue = baseHue * (1 - spotlight) + 200 * spotlight;
          const sat = 70 + waveFactor * 25 + spotlight * 15;
          const light = 50 + waveFactor * 25 + spotlight * 25;
          const alpha = (compact ? 0.18 : 0.12) + waveFactor * 0.42 + spotlight * 0.45 + noise * 0.05;

          ctx.fillStyle = `hsla(${hue.toFixed(1)}, ${sat.toFixed(1)}%, ${light.toFixed(1)}%, ${alpha.toFixed(2)})`;

          if (size > 5) {
            const r = Math.min(2.5, size * 0.22);
            ctx.beginPath();
            if (ctx.roundRect) {
              ctx.roundRect(x - size / 2, y - size / 2, size, size, r);
            } else {
              ctx.rect(x - size / 2, y - size / 2, size, size);
            }
            ctx.fill();
          } else {
            ctx.fillRect(x - size / 2, y - size / 2, size, size);
          }

          // Spotlight core highlight
          if (spotlight > 0.35) {
            ctx.fillStyle = `rgba(255, 255, 255, ${(spotlight * 0.45).toFixed(2)})`;
            const coreSize = Math.max(1.5, size * 0.26);
            ctx.fillRect(x - coreSize / 2, y - coreSize / 2, coreSize, coreSize);
          }
        }
      }

      if (!motion.matches) frame = requestAnimationFrame(paint);
    };

    const resize = () => {
      cancelAnimationFrame(frame);
      const rect = canvas.getBoundingClientRect();
      width = Math.max(1, rect.width); height = Math.max(1, rect.height);
      const dpr = Math.min(devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paint(performance.now());
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
    observer?.observe(canvas);
    motion.addEventListener('change', resize);
    resize();
    return () => { cancelAnimationFrame(frame); observer?.disconnect(); motion.removeEventListener('change', resize); };
  }, [compact]);

  return (
    <div
      onMouseMove={compact ? undefined : handleMouseMove}
      onMouseLeave={compact ? undefined : handleMouseLeave}
      style={{
        position: 'absolute',
        inset: 0,
        background: '#050508',
        overflow: 'hidden',
        borderRadius: compact ? 'inherit' : undefined,
        pointerEvents: compact ? 'none' : undefined,
      }}
    >
      <canvas ref={canvasRef} aria-hidden="true" style={{ width: '100%', height: '100%', display: 'block' }} />
      {!compact && (
        <div className="reference-progress-pill" role="progressbar"
          aria-label="Reference image generation" aria-valuemin={0} aria-valuemax={100}
          aria-valuenow={percent ?? undefined} aria-valuetext={progressText}
          title={progressText} data-indeterminate={percent === null}>
          {percent === null ? 'Working…' : `${percent} %`}
        </div>
      )}
    </div>
  );
}
