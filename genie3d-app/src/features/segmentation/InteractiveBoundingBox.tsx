import React, { useState, useRef } from 'react';
import type { PipelineTier, QualityGatesStatus } from './useTieredSegmentation';

interface InteractiveBoundingBoxProps {
  bbox: [number, number, number, number]; // [x1, y1, x2, y2] in image native pixel coordinates
  imgWidth: number;
  imgHeight: number;
  canvasDisplayWidth: number;
  canvasDisplayHeight: number;
  tier: PipelineTier;
  qualityGates?: QualityGatesStatus | null;
  heuristicsMethod?: string | null;
  elapsedTimes?: { tier0?: number; tier1?: number; tier2?: number };
  isProcessing?: boolean;
  onBBoxChange: (newBBox: [number, number, number, number]) => void;
  onBBoxCommit: (newBBox: [number, number, number, number]) => void;
}

type HandleType = 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'e' | 'w';

export const InteractiveBoundingBox: React.FC<InteractiveBoundingBoxProps> = ({
  bbox,
  imgWidth,
  imgHeight,
  canvasDisplayWidth,
  canvasDisplayHeight,
  tier,
  qualityGates,
  heuristicsMethod,
  elapsedTimes,
  isProcessing = false,
  onBBoxChange,
  onBBoxCommit,
}) => {
  const [activeHandle, setActiveHandle] = useState<HandleType | null>(null);
  const dragStartRef = useRef<{
    startX: number;
    startY: number;
    initialBBox: [number, number, number, number];
  } | null>(null);

  // Coordinate scaling between native image space and display canvas space
  const scaleX = canvasDisplayWidth / (imgWidth || 1);
  const scaleY = canvasDisplayHeight / (imgHeight || 1);

  const [x1, y1, x2, y2] = bbox;
  const dispX = Math.round(x1 * scaleX);
  const dispY = Math.round(y1 * scaleY);
  const dispW = Math.round((x2 - x1) * scaleX);
  const dispH = Math.round((y2 - y1) * scaleY);

  const handlePointerDown = (handle: HandleType, e: React.PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);

    setActiveHandle(handle);
    dragStartRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      initialBBox: [...bbox] as [number, number, number, number],
    };
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!activeHandle || !dragStartRef.current) return;
    e.stopPropagation();
    e.preventDefault();

    const dx = (e.clientX - dragStartRef.current.startX) / scaleX;
    const dy = (e.clientY - dragStartRef.current.startY) / scaleY;
    const [initX1, initY1, initX2, initY2] = dragStartRef.current.initialBBox;

    let nx1 = initX1;
    let ny1 = initY1;
    let nx2 = initX2;
    let ny2 = initY2;

    const minSize = 24;

    switch (activeHandle) {
      case 'nw':
        nx1 = Math.min(initX2 - minSize, Math.max(0, initX1 + dx));
        ny1 = Math.min(initY2 - minSize, Math.max(0, initY1 + dy));
        break;
      case 'ne':
        nx2 = Math.max(initX1 + minSize, Math.min(imgWidth, initX2 + dx));
        ny1 = Math.min(initY2 - minSize, Math.max(0, initY1 + dy));
        break;
      case 'sw':
        nx1 = Math.min(initX2 - minSize, Math.max(0, initX1 + dx));
        ny2 = Math.max(initY1 + minSize, Math.min(imgHeight, initY2 + dy));
        break;
      case 'se':
        nx2 = Math.max(initX1 + minSize, Math.min(imgWidth, initX2 + dx));
        ny2 = Math.max(initY1 + minSize, Math.min(imgHeight, initY2 + dy));
        break;
      case 'n':
        ny1 = Math.min(initY2 - minSize, Math.max(0, initY1 + dy));
        break;
      case 's':
        ny2 = Math.max(initY1 + minSize, Math.min(imgHeight, initY2 + dy));
        break;
      case 'w':
        nx1 = Math.min(initX2 - minSize, Math.max(0, initX1 + dx));
        break;
      case 'e':
        nx2 = Math.max(initX1 + minSize, Math.min(imgWidth, initX2 + dx));
        break;
    }

    const updated: [number, number, number, number] = [
      Math.round(nx1),
      Math.round(ny1),
      Math.round(nx2),
      Math.round(ny2),
    ];
    onBBoxChange(updated);
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (activeHandle) {
      e.stopPropagation();
      e.preventDefault();
      try {
        (e.target as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {}
      setActiveHandle(null);
      dragStartRef.current = null;
      onBBoxCommit(bbox);
    }
  };

  // Color scheme based on active tier
  const isTier0 = tier === 'tier0';
  const isTier1 = tier === 'tier1';
  const isTier2 = tier === 'tier2';

  const borderColor = isTier0
    ? '#38BDF8' // Sky blue for Frame 1 heuristics
    : isTier1
    ? '#06B6D4' // Cyan for salient object proposal
    : '#10B981'; // Emerald for production BiRefNet matte

  const handleColor = isTier0 ? '#38BDF8' : isTier1 ? '#06B6D4' : '#10B981';

  return (
    <div
      style={{
        position: 'absolute',
        left: dispX,
        top: dispY,
        width: dispW,
        height: dispH,
        border: `2px solid ${borderColor}`,
        boxShadow: activeHandle
          ? `0 0 16px ${borderColor}, inset 0 0 12px ${borderColor}33`
          : `0 0 8px ${borderColor}88`,
        pointerEvents: 'none',
        zIndex: 50,
        transition: activeHandle ? 'none' : 'all 0.15s ease-out',
      }}
    >
      {/* ── Status Pill Badge Floating Above Crop Box ────────────────────── */}
      <div
        style={{
          position: 'absolute',
          top: -30,
          left: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          background: 'rgba(15, 23, 42, 0.92)',
          backdropFilter: 'blur(10px)',
          WebkitBackdropFilter: 'blur(10px)',
          border: `1px solid ${borderColor}66`,
          borderRadius: 6,
          padding: '2px 8px',
          fontSize: 11,
          fontFamily: 'Inter, sans-serif',
          fontWeight: 600,
          color: '#F8FAFC',
          whiteSpace: 'nowrap',
          boxShadow: '0 4px 12px rgba(0, 0, 0, 0.4)',
          pointerEvents: 'none',
        }}
      >
        <span
          style={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            background: borderColor,
            boxShadow: `0 0 6px ${borderColor}`,
          }}
        />

        {isTier0 && (
          <span>
            Tier 0: Direct Pixel Scan (Frame 1 • {heuristicsMethod === 'alpha_scan' ? 'Alpha' : 'Studio Delta'} • {elapsedTimes?.tier0 || '<3'}ms)
          </span>
        )}

        {isTier1 && (
          <span>
            Tier 1: Salient Object Snapped ({elapsedTimes?.tier1 ? `${elapsedTimes.tier1}ms` : '30ms'})
          </span>
        )}

        {isTier2 && (
          <span>
            Tier 2: BiRefNet Production Matte ({elapsedTimes?.tier2 ? `${elapsedTimes.tier2}ms` : '180ms'}){isProcessing ? ' • Refining…' : ''}
          </span>
        )}

        {qualityGates?.plinth_expanded && (
          <span
            style={{
              marginLeft: 4,
              background: 'rgba(16, 185, 129, 0.25)',
              color: '#34D399',
              padding: '1px 5px',
              borderRadius: 4,
              fontSize: 10,
            }}
          >
            🛡️ Plinth Guard +20%
          </span>
        )}

        {qualityGates?.topological_refiner_used && (
          <span
            style={{
              marginLeft: 4,
              background: 'rgba(56, 189, 248, 0.25)',
              color: '#38BDF8',
              padding: '1px 5px',
              borderRadius: 4,
              fontSize: 10,
            }}
          >
            🧩 SAM 2.1 Refined
          </span>
        )}

        {qualityGates?.depth_cut_applied && (
          <span
            style={{
              marginLeft: 4,
              background: 'rgba(168, 85, 247, 0.25)',
              color: '#C084FC',
              padding: '1px 5px',
              borderRadius: 4,
              fontSize: 10,
            }}
          >
            🌊 Depth-Guided Cut
          </span>
        )}
      </div>

      {/* ── Rule-of-Thirds Grid while Dragging ──────────────────────────── */}
      {activeHandle && (
        <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', opacity: 0.35 }}>
          <div style={{ position: 'absolute', left: '33.33%', top: 0, bottom: 0, width: 1, background: borderColor }} />
          <div style={{ position: 'absolute', left: '66.66%', top: 0, bottom: 0, width: 1, background: borderColor }} />
          <div style={{ position: 'absolute', top: '33.33%', left: 0, right: 0, height: 1, background: borderColor }} />
          <div style={{ position: 'absolute', top: '66.66%', left: 0, right: 0, height: 1, background: borderColor }} />
        </div>
      )}

      {/* ── 8 Interactive Drag Handles ──────────────────────────────────── */}
      {/* Corners */}
      {(['nw', 'ne', 'sw', 'se'] as HandleType[]).map((handle) => {
        const isNorth = handle.includes('n');
        const isWest = handle.includes('w');
        const cursor = handle === 'nw' || handle === 'se' ? 'nwse-resize' : 'nesw-resize';

        return (
          <div
            key={handle}
            onPointerDown={(e) => handlePointerDown(handle, e)}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            style={{
              position: 'absolute',
              top: isNorth ? -6 : undefined,
              bottom: !isNorth ? -6 : undefined,
              left: isWest ? -6 : undefined,
              right: !isWest ? -6 : undefined,
              width: 12,
              height: 12,
              borderRadius: 3,
              background: handleColor,
              boxShadow: `0 0 6px ${handleColor}`,
              border: '2px solid #0F172A',
              cursor,
              pointerEvents: 'auto',
              zIndex: 60,
            }}
          />
        );
      })}

      {/* Edges */}
      <div
        onPointerDown={(e) => handlePointerDown('n', e)}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        style={{
          position: 'absolute',
          top: -4,
          left: '50%',
          transform: 'translateX(-50%)',
          width: 28,
          height: 8,
          borderRadius: 4,
          background: handleColor,
          cursor: 'ns-resize',
          pointerEvents: 'auto',
          zIndex: 55,
        }}
      />
      <div
        onPointerDown={(e) => handlePointerDown('s', e)}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        style={{
          position: 'absolute',
          bottom: -4,
          left: '50%',
          transform: 'translateX(-50%)',
          width: 28,
          height: 8,
          borderRadius: 4,
          background: handleColor,
          cursor: 'ns-resize',
          pointerEvents: 'auto',
          zIndex: 55,
        }}
      />
      <div
        onPointerDown={(e) => handlePointerDown('w', e)}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        style={{
          position: 'absolute',
          left: -4,
          top: '50%',
          transform: 'translateY(-50%)',
          width: 8,
          height: 28,
          borderRadius: 4,
          background: handleColor,
          cursor: 'ew-resize',
          pointerEvents: 'auto',
          zIndex: 55,
        }}
      />
      <div
        onPointerDown={(e) => handlePointerDown('e', e)}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        style={{
          position: 'absolute',
          right: -4,
          top: '50%',
          transform: 'translateY(-50%)',
          width: 8,
          height: 28,
          borderRadius: 4,
          background: handleColor,
          cursor: 'ew-resize',
          pointerEvents: 'auto',
          zIndex: 55,
        }}
      />
    </div>
  );
};
