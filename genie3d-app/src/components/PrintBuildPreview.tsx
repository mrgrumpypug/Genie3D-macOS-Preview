import React, { useEffect, useRef, useState, useCallback } from 'react';

interface PrintBuildPreviewProps {
  imageUrl: string;
  progress?: number; // 0.0 to 1.0
  prompt?: string;
}

/**
 * Layer-by-layer 3D build animation.
 *
 * The dot sweeps left → right → left across the silhouette edge bounds at
 * the current scan-line.  When the sweep completes a full cycle the build
 * height snaps up by one layer.  This gives the illusion of a laser
 * sintering printer that deposits material scan-line by scan-line.
 *
 * Between real backend progress updates, a synthetic micro-creep keeps the
 * animation moving so it never looks frozen.
 */
export const PrintBuildPreview: React.FC<PrintBuildPreviewProps> = ({
  imageUrl,
  progress = 0,
  prompt,
}) => {
  // ── Smooth build target with synthetic micro-creep ──
  const [buildPercent, setBuildPercent] = useState(0);        // continuous 0–100
  const [committedLayer, setCommittedLayer] = useState(0);    // discrete layer index 0–128
  const animFrameRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number | null>(null);
  const lastRealTarget = useRef(0);
  const lastRealChangeTime = useRef(0);
  const syntheticCreep = useRef(0);
  const MICRO_CREEP_RATE = 0.012;       // %/frame at 60 fps when idle
  const MAX_CREEP_AHEAD = 4.5;          // never drift more than this % past real target
  const TOTAL_LAYERS = 128;

  // The dot sweep drives layer commitment.
  // sweepPhase tracks the CSS animation cycle count. Each full cycle (0→1)
  // commits one layer if the build target allows it.
  const sweepCycleRef = useRef(0);       // monotonic sweep-cycle counter
  const lastSweepCommitRef = useRef(0);  // cycle count at last layer commit

  useEffect(() => {
    const target = Math.max(2, Math.min(100, Math.round((progress || 0) * 100)));

    if (Math.abs(target - lastRealTarget.current) > 0.5) {
      lastRealTarget.current = target;
      lastRealChangeTime.current = performance.now();
      syntheticCreep.current = 0;
    }

    const loop = (time: number) => {
      if (lastTimeRef.current !== null) {
        const delta = time - lastTimeRef.current;
        const dtFactor = delta / 16.67;

        setBuildPercent(prev => {
          const realTarget = lastRealTarget.current;
          const msSinceUpdate = time - lastRealChangeTime.current;

          if (msSinceUpdate > 800 && syntheticCreep.current < MAX_CREEP_AHEAD && realTarget < 98) {
            const decayFactor = 1 - (syntheticCreep.current / MAX_CREEP_AHEAD);
            syntheticCreep.current += MICRO_CREEP_RATE * dtFactor * decayFactor;
          }

          const effectiveTarget = Math.min(100, realTarget + syntheticCreep.current);

          if (prev < effectiveTarget) {
            const diff = effectiveTarget - prev;
            const step = Math.max(0.03, diff * 0.06) * dtFactor;
            return Math.min(effectiveTarget, prev + step);
          } else if (prev > effectiveTarget + 1) {
            return effectiveTarget;
          }
          return prev;
        });

        // Advance the sweep cycle counter (~1.6s per full cycle matching the CSS animation)
        sweepCycleRef.current += (delta / 1600);
      }
      lastTimeRef.current = time;
      animFrameRef.current = requestAnimationFrame(loop);
    };

    animFrameRef.current = requestAnimationFrame(loop);
    return () => {
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
      lastTimeRef.current = null;
    };
  }, [progress]);

  // Derive how many layers the current buildPercent allows
  const maxAllowedLayer = Math.max(1, Math.min(TOTAL_LAYERS, Math.round((buildPercent / 100) * TOTAL_LAYERS)));

  // Commit the next layer each time the sweep dot completes a full cycle
  useEffect(() => {
    // Check every animation frame whether a new cycle completed
    const tick = () => {
      const currentCycles = Math.floor(sweepCycleRef.current);
      if (currentCycles > lastSweepCommitRef.current && committedLayer < maxAllowedLayer) {
        lastSweepCommitRef.current = currentCycles;
        setCommittedLayer(prev => {
          const next = Math.min(prev + 1, maxAllowedLayer);
          return next;
        });
      }
    };
    const id = setInterval(tick, 50); // poll at 20 Hz — lightweight
    return () => clearInterval(id);
  }, [maxAllowedLayer, committedLayer]);

  // When maxAllowedLayer jumps ahead significantly (batch backend update),
  // rapidly catch up the committed layer so it doesn't take 128×1.6s
  useEffect(() => {
    if (maxAllowedLayer - committedLayer > 3) {
      // Burst: commit layers rapidly until caught up
      const burst = setInterval(() => {
        setCommittedLayer(prev => {
          if (prev >= maxAllowedLayer) {
            clearInterval(burst);
            return prev;
          }
          return prev + 1;
        });
      }, 80); // ~12 layers/sec burst speed
      return () => clearInterval(burst);
    }
  }, [maxAllowedLayer, committedLayer]);

  // ── Derived display values ──
  const displayHeight = Math.max(1.5, (committedLayer / TOTAL_LAYERS) * 100);
  const activeLayerIndex = committedLayer;
  const buildComplete = committedLayer >= TOTAL_LAYERS - 1;

  // ── Silhouette alpha-channel scan for laser edge clamping ──
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imgNatW = useRef(0);
  const imgNatH = useRef(0);
  const alphaDataRef = useRef<Uint8ClampedArray | null>(null);

  const onSilhouetteLoad = useCallback((e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    if (!canvasRef.current) return;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    imgNatW.current = w;
    imgNatH.current = h;
    const canvas = canvasRef.current;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    alphaDataRef.current = ctx.getImageData(0, 0, w, h).data;
  }, []);

  const getSilhouetteExtents = useCallback((heightPct: number): [number, number] => {
    const data = alphaDataRef.current;
    const w = imgNatW.current;
    const h = imgNatH.current;
    if (!data || w === 0 || h === 0) return [10, 90];

    const row = Math.max(0, Math.min(h - 1, Math.round(h * (1 - heightPct / 100))));

    const bandHalf = 3;
    let left = w;
    let right = 0;
    for (let dy = -bandHalf; dy <= bandHalf; dy++) {
      const r = Math.max(0, Math.min(h - 1, row + dy));
      for (let x = 0; x < w; x++) {
        if (data[(r * w + x) * 4 + 3] > 20) {
          if (x < left) left = x;
          if (x > right) right = x;
        }
      }
    }

    if (left >= right) return [10, 90];
    const margin = Math.round(w * 0.01);
    left = Math.max(0, left - margin);
    right = Math.min(w - 1, right + margin);
    return [(left / w) * 100, (right / w) * 100];
  }, []);

  const [laserExtents, setLaserExtents] = useState<[number, number]>([10, 90]);
  useEffect(() => {
    setLaserExtents(getSilhouetteExtents(displayHeight));
  }, [displayHeight, getSilhouetteExtents]);

  const laserLeftPct = laserExtents[0];
  const laserRightPct = laserExtents[1];
  const laserWidthPct = Math.max(2, laserRightPct - laserLeftPct);

  return (
    <div style={{
      position: 'relative',
      width: '100%',
      height: '100%',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
      userSelect: 'none',
      pointerEvents: 'none',
    }}>
      {/* Hidden canvas for alpha sampling */}
      <canvas ref={canvasRef} style={{ display: 'none' }} />

      {/* ── SVG Filters for 3D Viewport Clay Aesthetic ── */}
      <svg width="0" height="0" style={{ position: 'absolute', pointerEvents: 'none' }}>
        <defs>
          {/*
            Viewport Clay Filter:
            1. Desaturate input to pure grayscale luminance.
            2. Map luminance curve to the 3D viewport default material color (#8EC5FC).
               - Deep shadows: slate blue-gray (#161e31)
               - Midtones: electric clay blue (#8ec5fc)
               - Specular highlights: crisp sky (#d6edff)
            3. Preserves original alpha transparency completely.
          */}
          <filter id="viewport-clay-filter" colorInterpolationFilters="sRGB">
            <feColorMatrix
              type="matrix"
              values="
                0.299 0.587 0.114 0 0
                0.299 0.587 0.114 0 0
                0.299 0.587 0.114 0 0
                0     0     0     1 0"
              result="gray"
            />
            <feComponentTransfer in="gray" result="tinted">
              <feFuncR type="linear" slope="0.75" intercept="0.09" />
              <feFuncG type="linear" slope="0.80" intercept="0.13" />
              <feFuncB type="linear" slope="0.94" intercept="0.22" />
            </feComponentTransfer>
            <feComponentTransfer in="tinted">
              <feFuncR type="linear" slope="1.08" intercept="-0.04" />
              <feFuncG type="linear" slope="1.08" intercept="-0.04" />
              <feFuncB type="linear" slope="1.08" intercept="-0.04" />
            </feComponentTransfer>
          </filter>

          {/* Blueprint Ghost Filter: dark blueprint wireframe silhouette */}
          <filter id="blueprint-ghost-filter" colorInterpolationFilters="sRGB">
            <feColorMatrix
              type="matrix"
              values="
                0.299 0.587 0.114 0 0
                0.299 0.587 0.114 0 0
                0.299 0.587 0.114 0 0
                0     0     0     1 0"
              result="gray"
            />
            <feComponentTransfer in="gray">
              <feFuncR type="linear" slope="0.25" intercept="0.05" />
              <feFuncG type="linear" slope="0.45" intercept="0.10" />
              <feFuncB type="linear" slope="0.75" intercept="0.20" />
            </feComponentTransfer>
          </filter>
        </defs>
      </svg>

      {/* ── Keyframe Animations ── */}
      <style>{`
        /* Left-to-right then right-to-left raster sweep — constrained to laser container */
        @keyframes print-raster-sweep {
          0% {
            left: 0%;
            transform: translate(-50%, -50%);
          }
          50% {
            left: 100%;
            transform: translate(-50%, -50%);
          }
          100% {
            left: 0%;
            transform: translate(-50%, -50%);
          }
        }

        /* Ambient scanline glow wave */
        @keyframes laser-glow-pulse {
          0%, 100% {
            opacity: 0.82;
            filter: drop-shadow(0 0 6px rgba(56, 189, 248, 0.8)) drop-shadow(0 0 16px rgba(96, 165, 250, 0.4));
          }
          50% {
            opacity: 1;
            filter: drop-shadow(0 0 12px rgba(56, 189, 248, 1)) drop-shadow(0 0 28px rgba(142, 197, 252, 0.7));
          }
        }

        /* Status beacon pulse */
        @keyframes beacon-ping {
          0% { transform: scale(0.95); opacity: 0.8; }
          50% { transform: scale(1.15); opacity: 1; }
          100% { transform: scale(0.95); opacity: 0.8; }
        }

        /* Subtle edge glow at the build boundary */
        @keyframes edge-shimmer {
          0%, 100% { opacity: 0.25; }
          50% { opacity: 0.55; }
        }

        /* Layer commit flash — brief brightening when a new layer solidifies */
        @keyframes layer-commit-flash {
          0% { opacity: 0.7; }
          30% { opacity: 1; }
          100% { opacity: 0.7; }
        }
      `}</style>

      {/* ── Model & Build Stage Container ── */}
      <div style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        maxHeight: '60vh',
        maxWidth: '60vw',
        marginBottom: 70,
      }}>

        {/* ── Top Status Badge ── */}
        <div style={{
          position: 'absolute',
          top: -38,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '4px 14px',
          background: 'rgba(15, 23, 42, 0.75)',
          border: '1px solid rgba(56, 189, 248, 0.3)',
          borderRadius: 20,
          backdropFilter: 'blur(10px)',
          boxShadow: '0 4px 20px rgba(0, 0, 0, 0.4), 0 0 12px rgba(56, 189, 248, 0.2)',
          zIndex: 30,
        }}>
          <div style={{
            width: 7,
            height: 7,
            borderRadius: '50%',
            background: '#38BDF8',
            boxShadow: '0 0 8px #38BDF8',
            animation: 'beacon-ping 1.6s ease-in-out infinite',
          }} />
          <span style={{
            fontSize: 11,
            fontWeight: 600,
            letterSpacing: '0.04em',
            color: '#BAE6FD',
            textTransform: 'uppercase',
          }}>
            3D Mesh Synthesis • Pass 1 • Layer {activeLayerIndex}/{TOTAL_LAYERS}
          </span>
        </div>

        {prompt && (
          <div style={{
            position: 'absolute',
            top: -14,
            fontSize: 11,
            color: 'var(--text-dim)',
            maxWidth: 360,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}>
            "{prompt}"
          </div>
        )}

        {/* ── The Visual Cutout Frame ── */}
        <div
          onContextMenu={e => e.preventDefault()}
          style={{
            position: 'relative',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
            userSelect: 'none',
            WebkitUserSelect: 'none',
            // Ensure silhouette + laser render above the floor grid
            zIndex: 10,
          }}
        >

          {/* 1. Base Blueprint Ghost Layer (Pre-visualized target envelope) */}
          <img
            src={imageUrl}
            alt="Target Blueprint"
            draggable={false}
            onContextMenu={e => e.preventDefault()}
            crossOrigin="anonymous"
            onLoad={onSilhouetteLoad}
            style={{
              maxHeight: '52vh',
              maxWidth: '52vw',
              objectFit: 'contain',
              display: 'block',
              filter: 'url(#blueprint-ghost-filter) blur(0.5px)',
              opacity: 0.18,
              userSelect: 'none',
              WebkitUserSelect: 'none',
              pointerEvents: 'none',
            }}
          />

          {/* 2. Actively Built Clay Layer — clips to committed layer height */}
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              clipPath: `inset(calc(100% - ${displayHeight}%) 0 0 0)`,
              transition: 'clip-path 0.15s ease-out',
              pointerEvents: 'none',
              userSelect: 'none',
              WebkitUserSelect: 'none',
            }}
          >
            <img
              src={imageUrl}
              alt="Synthesizing Clay Geometry"
              draggable={false}
              onContextMenu={e => e.preventDefault()}
              crossOrigin="anonymous"
              style={{
                maxHeight: '52vh',
                maxWidth: '52vw',
                objectFit: 'contain',
                display: 'block',
                filter: 'url(#viewport-clay-filter) contrast(1.15) drop-shadow(0 0 14px rgba(142, 197, 252, 0.35))',
                opacity: 0.95,
                userSelect: 'none',
                WebkitUserSelect: 'none',
                pointerEvents: 'none',
              }}
            />
          </div>

          {/* 2b. Glowing edge at the build boundary — masked to silhouette */}
          {!buildComplete && (
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                clipPath: `inset(calc(100% - ${displayHeight}% - 3px) 0 calc(${displayHeight}% - 3px) 0)`,
                transition: 'clip-path 0.15s ease-out',
                pointerEvents: 'none',
                animation: 'edge-shimmer 2s ease-in-out infinite',
              }}
            >
              <img
                src={imageUrl}
                alt=""
                draggable={false}
                onContextMenu={e => e.preventDefault()}
                crossOrigin="anonymous"
                style={{
                  maxHeight: '52vh',
                  maxWidth: '52vw',
                  objectFit: 'contain',
                  display: 'block',
                  filter: 'brightness(2) saturate(0) drop-shadow(0 0 8px rgba(56, 189, 248, 0.9)) drop-shadow(0 0 18px rgba(96, 165, 250, 0.6))',
                  opacity: 0.45,
                  userSelect: 'none',
                  WebkitUserSelect: 'none',
                  pointerEvents: 'none',
                }}
              />
            </div>
          )}

          {/* 3. Active Laser Print Head & Sweep Line — constrained to silhouette edges */}
          {!buildComplete && (
            <div
              style={{
                position: 'absolute',
                top: `calc(100% - ${displayHeight}%)`,
                left: `${laserLeftPct}%`,
                width: `${laserWidthPct}%`,
                height: 2,
                pointerEvents: 'none',
                zIndex: 25,
                transition: 'top 0.15s ease-out, left 0.25s ease-out, width 0.25s ease-out',
              }}
            >
              {/* Glowing horizontal laser line */}
              <div
                style={{
                  width: '100%',
                  height: '100%',
                  background: 'linear-gradient(90deg, transparent 0%, rgba(56, 189, 248, 0.7) 8%, #93C5FD 50%, rgba(56, 189, 248, 0.7) 92%, transparent 100%)',
                  animation: 'laser-glow-pulse 1.4s ease-in-out infinite',
                }}
              />

              {/* Print Head Nozzle — sweeps L↔R within laser bounds */}
              <div
                style={{
                  position: 'absolute',
                  top: '50%',
                  width: 9,
                  height: 9,
                  borderRadius: '50%',
                  background: '#FFFFFF',
                  boxShadow: '0 0 8px #38BDF8, 0 0 18px #60A5FA, 0 0 32px #93C5FD, 0 0 45px rgba(142, 197, 252, 0.8)',
                  animation: 'print-raster-sweep 1.6s ease-in-out infinite',
                  zIndex: 26,
                }}
              >
                {/* Vertical deposition laser beam pulse */}
                <div
                  style={{
                    position: 'absolute',
                    top: -12,
                    left: '50%',
                    width: 2,
                    height: 24,
                    transform: 'translateX(-50%)',
                    background: 'linear-gradient(to bottom, transparent, #67E8F9, #FFFFFF, #38BDF8, transparent)',
                    opacity: 0.9,
                    filter: 'blur(0.5px)',
                  }}
                />
              </div>
            </div>
          )}

        </div>

        {/* ── 4. Floor Grid — matches Viewport3D drei Grid appearance ──
             Viewport3D: cellSize=0.3, cellColor=#1E293B, sectionSize=1.5 (5×cell),
             sectionColor=#3B82F6, fadeDistance=12, fadeStrength=1.2, infiniteGrid
             Background: radial-gradient(ellipse at center, #0a0a18 0%, #050508 100%)
             Grid sits at y=-1.05.
             
             CSS approximation: cell ≈ 18px, section ≈ 90px (5×cell),
             with a smooth radial fade and the same dark background tint.
        */}
        <div style={{
          position: 'absolute',
          bottom: -46,
          width: 520,
          height: 190,
          perspective: 600,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1,           // ← behind the silhouette (zIndex 10)
          pointerEvents: 'none',
        }}>
          {/* Tilted 3D Viewport Floor Plane */}
          <div style={{
            position: 'relative',
            width: 480,
            height: 230,
            transform: 'rotateX(72deg)',
            transformOrigin: 'center center',
            // Radial fade matching drei Grid's fadeDistance + fadeStrength
            WebkitMaskImage: 'radial-gradient(ellipse 65% 55% at 50% 45%, #000 10%, rgba(0,0,0,0.50) 40%, rgba(0,0,0,0.15) 65%, transparent 80%)',
            maskImage: 'radial-gradient(ellipse 65% 55% at 50% 45%, #000 10%, rgba(0,0,0,0.50) 40%, rgba(0,0,0,0.15) 65%, transparent 80%)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}>
            {/* Ambient ground glow — matches Viewport3D bg radial-gradient(#0a0a18 → #050508) */}
            <div style={{
              position: 'absolute',
              inset: 0,
              background: 'radial-gradient(ellipse at 50% 45%, rgba(10, 10, 24, 0.55) 0%, rgba(5, 5, 8, 0.40) 50%, transparent 75%)',
            }} />

            {/* Contact shadow / subtle blue up-light under model */}
            <div style={{
              position: 'absolute',
              inset: 0,
              background: 'radial-gradient(ellipse 40% 35% at 50% 45%, rgba(59, 130, 246, 0.10) 0%, transparent 60%)',
            }} />

            {/* Minor cell grid — cellSize=0.3 → ~18px, cellColor=#1E293B, cellThickness=0.4 → 0.5px */}
            <div style={{
              position: 'absolute',
              inset: 0,
              backgroundImage: `
                linear-gradient(rgba(30, 41, 59, 0.50) 0.5px, transparent 0.5px),
                linear-gradient(90deg, rgba(30, 41, 59, 0.50) 0.5px, transparent 0.5px)
              `,
              backgroundSize: '18px 18px',
              backgroundPosition: 'center center',
            }} />

            {/* Major section grid — sectionSize=1.5 → 90px (5×cell), sectionColor=#3B82F6, sectionThickness=0.8 → 1px */}
            <div style={{
              position: 'absolute',
              inset: 0,
              backgroundImage: `
                linear-gradient(rgba(59, 130, 246, 0.30) 1px, transparent 1px),
                linear-gradient(90deg, rgba(59, 130, 246, 0.30) 1px, transparent 1px)
              `,
              backgroundSize: '90px 90px',
              backgroundPosition: 'center center',
            }} />
          </div>
        </div>

      </div>
    </div>
  );
};
