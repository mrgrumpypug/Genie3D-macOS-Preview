import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';

const API = 'http://127.0.0.1:8765';

interface ProgressOverlayProps {
  jobId: string;
  compact?: boolean;
  onComplete: (glbUrl: string, materialReport?: Record<string, any>) => void;
  onError: (msg: string) => void;
  onProgressChange?: (progress: number) => void;
}

export const ProgressOverlay: React.FC<ProgressOverlayProps> = ({ jobId, compact = false, onComplete, onError, onProgressChange }) => {
  const [isCancelling, setIsCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const [rawText, setRawText]     = useState<string>('');
  const [progress, setProgress]   = useState(0);
  const [isDone, setIsDone]       = useState(false);
  const logEndRef                 = useRef<HTMLDivElement>(null);
  const esRef                     = useRef<EventSource | null>(null);

  useEffect(() => {
    let disposed = false;
    const es = new EventSource(`${API}/status/${jobId}`);
    esRef.current = es;

    es.onmessage = (event) => {
      if (disposed) return;
      try {
        const data = JSON.parse(event.data);
        if (data.log) {
          setRawText(prev => {
            const next = prev + data.log;
            return next.length > 30000 ? next.slice(-20000) : next;
          });
        }
        if (typeof data.progress === 'number') {
          setProgress(data.progress);
          onProgressChange?.(data.progress);
        }

        if (data.done) {
          es.close();
          setIsDone(true);
          if (data.error) {
            onError(data.error);
          } else {
            onComplete(`${API}/download/${jobId}`, data.surface_report
              ? { ...data.material_report, surface_finish: data.surface_report } : data.material_report);
          }
        }
      } catch (e) {
        console.warn('SSE parse error', e);
      }
    };

    es.onerror = () => {
      if (disposed) return;
      es.close();
      onError('Connection to generation server was lost mid-progress (process crashed or memory limit exceeded).');
    };

    return () => { disposed = true; es.close(); };
  }, [jobId]);

  // Compute display lines correctly handling \r (carriage return) and deduplicating consecutive identical lines
  const displayLines = React.useMemo(() => {
    const normalize = (l: string) => l.replace(/^\[Genie3D\]\[.*?\]\s*/, '').trim();
    const lines: string[] = [];
    let currentLine = '';
    for (let i = 0; i < rawText.length; i++) {
      const char = rawText[i];
      if (char === '\r') {
        currentLine = '';
      } else if (char === '\n') {
        const normCurrent = normalize(currentLine);
        const normLast = lines.length > 0 ? normalize(lines[lines.length - 1]) : '';
        if (normCurrent && normCurrent !== normLast) {
          lines.push(currentLine);
        }
        currentLine = '';
      } else {
        currentLine += char;
      }
    }
    const normCurrent = normalize(currentLine);
    const normLast = lines.length > 0 ? normalize(lines[lines.length - 1]) : '';
    if (normCurrent && normCurrent !== normLast) {
      lines.push(currentLine);
    }
    return lines;
  }, [rawText]);

  const [isCollapsed, setIsCollapsed] = useState(compact);
  const [isDragging, setIsDragging]   = useState(false);
  const [dragDelta, setDragDelta]     = useState(0);
  const [isHovered, setIsHovered]     = useState(false);
  const dragStartY                    = useRef<number | null>(null);
  const hasMovedRef                   = useRef<boolean>(false);

  const [ellipsis, setEllipsis]       = useState('');

  // Classic animated ellipsis: . -> .. -> ... -> loop
  useEffect(() => {
    if (isDone) return;
    const interval = setInterval(() => {
      setEllipsis(prev => (prev.length >= 3 ? '' : prev + '.'));
    }, 420);
    return () => clearInterval(interval);
  }, [isDone]);

  // Auto-scroll log
  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [displayLines]);

  const progressPct = Math.round(progress * 100);

  const FULL_HEIGHT = 338;
  const COLLAPSED_HEIGHT = 112;

  // Pointer drag handlers
  const handlePointerDown = (e: React.PointerEvent) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragStartY.current = e.clientY;
    hasMovedRef.current = false;
    setIsDragging(true);
    setDragDelta(0);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (dragStartY.current === null) return;
    const dy = e.clientY - dragStartY.current;
    if (Math.abs(dy) > 4) hasMovedRef.current = true;

    if (isCollapsed) {
      // Can drag upwards (negative dy) to expand
      setDragDelta(Math.max(-208, Math.min(20, dy)));
    } else {
      // Can drag downwards (positive dy) to collapse
      setDragDelta(Math.min(208, Math.max(-20, dy)));
    }
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (dragStartY.current === null) return;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {}

    if (!hasMovedRef.current) {
      // Clicked without moving: toggle collapse
      setIsCollapsed(prev => !prev);
    } else {
      // Dragged past threshold
      if (isCollapsed) {
        if (dragDelta < -35) setIsCollapsed(false);
      } else {
        if (dragDelta > 35) setIsCollapsed(true);
      }
    }
    dragStartY.current = null;
    setIsDragging(false);
    setDragDelta(0);
  };

  // Dynamic height calculation during drag vs rest
  let currentHeight: number;
  if (isDragging) {
    if (isCollapsed) {
      currentHeight = Math.min(FULL_HEIGHT, Math.max(COLLAPSED_HEIGHT, COLLAPSED_HEIGHT - dragDelta));
    } else {
      currentHeight = Math.max(COLLAPSED_HEIGHT, Math.min(FULL_HEIGHT, FULL_HEIGHT - dragDelta));
    }
  } else {
    currentHeight = isCollapsed ? COLLAPSED_HEIGHT : FULL_HEIGHT;
  }

  // Handle shape:
  // Inactive / resting: perfectly straight horizontal bar (bend = 0)
  // Only bends into an arrow in the direction you are actively dragging!
  let bend = 0;
  if (isDragging) {
    // When dragging down (positive dragDelta): bends downward (⌄)
    // When dragging up (negative dragDelta): bends upward (⌃)
    bend = Math.max(-6.5, Math.min(6.5, (dragDelta / 45) * 3.6));
  }

  const centerY = 7 + bend;
  const edgeY   = 7 - bend * 0.5;
  const chevronPath = `M 8 ${edgeY.toFixed(1)} L 22 ${centerY.toFixed(1)} L 36 ${edgeY.toFixed(1)}`;

  return (
    <motion.div
      className={compact ? 'liquid-progress' : undefined}
      initial={{ y: '100%', opacity: 0 }}
      animate={{ y: 0, opacity: 1, height: currentHeight }}
      exit={{ y: '100%', opacity: 0 }}
      transition={
        isDragging
          ? { height: { duration: 0 } }
          : {
              y: { type: 'spring', damping: 22, stiffness: 200 },
              opacity: { duration: 0.2 },
              height: { type: 'spring', damping: 26, stiffness: 260 },
            }
      }
      style={{
        position: 'absolute', bottom: 0, left: 0, right: 0,
        height: currentHeight,
        background: 'rgba(10,10,20,0.97)',
        backdropFilter: 'blur(20px)',
        borderTop: '1px solid var(--border)',
        borderRadius: 0,
        display: 'flex', flexDirection: 'column',
        zIndex: 200,
        boxShadow: '0 -8px 40px rgba(59,130,246,0.15)',
        // Preserve the top halo while clipping shadow spill along the sides.
        clipPath: 'inset(-80px 0 0 0)',
        overflow: 'hidden',
        ...(compact && {
          bottom: 20, borderRadius: 20, background: 'rgba(17, 31, 57, .72)',
          border: '1px solid rgba(166, 203, 255, .16)', clipPath: 'none',
          boxShadow: '0 12px 40px #01061366, inset 0 1px 0 #ffffff0a',
        }),
      }}
    >
      {/* ── iOS 9 Style Morphing Pull Tab Handle ── */}
      <div
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        title={isCollapsed ? 'Click or pull up to expand steps' : 'Click or pull down to minimize to progress bar'}
        style={{
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          paddingTop: 8,
          paddingBottom: 3,
          cursor: isDragging ? 'grabbing' : 'pointer',
          touchAction: 'none',
          userSelect: 'none',
          width: '100%',
        }}
      >
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 50,
          height: 16,
        }}>
          <svg width="44" height="14" viewBox="0 0 44 14" style={{ overflow: 'visible', pointerEvents: 'none' }}>
            <motion.path
              d={chevronPath}
              fill="none"
              stroke={isHovered ? 'var(--blue-400)' : 'rgba(255, 255, 255, 0.45)'}
              strokeWidth="3.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              animate={{
                d: chevronPath,
                stroke: isHovered ? '#60A5FA' : 'rgba(255, 255, 255, 0.45)',
              }}
              transition={{
                d: isDragging ? { duration: 0 } : { type: 'spring', damping: 22, stiffness: 280 },
                stroke: { duration: 0.15 },
              }}
            />
          </svg>
        </div>
      </div>

      {/* Header */}
      <div
        onClick={() => {
          if (!isDragging) setIsCollapsed(prev => !prev);
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '2px 20px 6px',
          cursor: 'pointer',
          userSelect: 'none',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center' }}>
          {isDone && !compact && <span style={{ fontSize: 14, marginRight: 8 }}>✅</span>}
          <span style={{ fontWeight: 700, fontSize: 14, color: 'var(--text-primary)' }}>
            {isDone ? (
              compact ? 'Opening mesh…' : 'Mesh Ready!'
            ) : (
              <>
                Generating 3D Mesh
                <span style={{ display: 'inline-block', width: 22, textAlign: 'left', letterSpacing: '1.5px' }}>
                  {ellipsis}
                </span>
              </>
            )}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {!isDone && <button className="btn btn-ghost" disabled={isCancelling} onClick={async event => {
            event.stopPropagation(); setIsCancelling(true); setCancelError('');
            try {
              const response = await fetch(`${API}/jobs/${jobId}/cancel`, { method: 'POST' });
              if (!response.ok) throw new Error('Cancellation could not be requested. The job is still running.');
            } catch (error) { setCancelError(String(error)); setIsCancelling(false); }
          }}>{isCancelling ? 'Cancelling…' : 'Cancel'}</button>}
          <span style={{ fontWeight: 700, fontSize: 20, color: 'var(--blue-400)' }}>
            {progressPct}%
          </span>
        </div>
      </div>

      {cancelError && <div role="alert" style={{ color: 'var(--red-400)', padding: '0 20px 8px' }}>{cancelError}</div>}
      {/* Progress bar */}
      <div style={{ padding: '0 20px', marginBottom: 16 }}>
        <div className="progress-track">
          <div className="progress-fill" style={{ width: `${progressPct}%`, transition: 'width 0.3s ease-out' }} />
        </div>
      </div>

      {/* Log stream */}
      <div style={{
        flex: 1,
        margin: '0 20px 16px',
        background: 'rgba(7,7,14,0.8)',
        borderRadius: 0,
        border: '1px solid var(--border)',
        overflowY: 'auto',
        padding: '10px 14px 14px',
        fontFamily: '"Cascadia Code", "Fira Code", Consolas, monospace',
        fontSize: 12,
        lineHeight: 1.7,
        display: isCollapsed && !isDragging ? 'none' : 'block',
        opacity: isCollapsed ? 0 : 1,
        transition: isDragging ? 'none' : 'opacity 0.2s ease',
      }}>
        <AnimatePresence initial={false}>
          {displayLines.map((line, i) => (
            <motion.div
              key={i}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.1 }}
              style={{
                color: line.startsWith('✗') || line.includes('Error') ? '#F87171' : 
                       line.startsWith('✓') ? '#34D399' : 'var(--text-muted)',
                whiteSpace: 'pre-wrap'
              }}
            >
              <span style={{ color: 'var(--blue-500)', marginRight: 8 }}>›</span>
              {line.replace(/^\[Genie3D\]\[.*?\]\s*/, '')}
            </motion.div>
          ))}
        </AnimatePresence>
        <div ref={logEndRef} />
      </div>
    </motion.div>
  );
};
