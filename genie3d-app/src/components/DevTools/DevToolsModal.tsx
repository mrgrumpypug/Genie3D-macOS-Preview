import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useDevStore, type EraserMethod, type ExtractionStrategy } from '../../store/useDevStore';
import { MeshDiagnostics } from './metrics/MeshDiagnostics';
import { FluidEraserControls } from './FluidEraserControls';

const API = 'http://127.0.0.1:8765';

interface CollapsibleDropdownProps {
  title: string;
  badge?: string;
  badgeColor?: string;
  icon?: string;
  isOpen: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}

const CollapsibleDropdown: React.FC<CollapsibleDropdownProps> = ({
  title,
  badge,
  badgeColor = '#38BDF8',
  icon,
  isOpen,
  onToggle,
  children,
}) => {
  return (
    <div
      style={{
        borderRadius: 8,
        border: '1px solid rgba(148, 163, 184, 0.18)',
        background: 'rgba(15, 23, 42, 0.65)',
        overflow: 'hidden',
        transition: 'border-color 0.2s',
      }}
    >
      {/* Dropdown Header Bar */}
      <button
        type="button"
        onClick={onToggle}
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '9px 12px',
          background: isOpen ? 'rgba(30, 41, 59, 0.6)' : 'rgba(30, 41, 59, 0.3)',
          border: 'none',
          cursor: 'pointer',
          color: '#F1F5F9',
          textAlign: 'left',
          transition: 'background 0.15s',
          userSelect: 'none',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = isOpen
            ? 'rgba(51, 65, 85, 0.65)'
            : 'rgba(51, 65, 85, 0.4)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = isOpen
            ? 'rgba(30, 41, 59, 0.6)'
            : 'rgba(30, 41, 59, 0.3)';
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {icon && <span style={{ fontSize: 13, lineHeight: 1 }}>{icon}</span>}
          <span style={{ fontWeight: 600, fontSize: 12, letterSpacing: '0.2px' }}>
            {title}
          </span>
          {badge && (
            <span
              style={{
                fontSize: 9.5,
                fontWeight: 600,
                padding: '1px 6px',
                borderRadius: 4,
                background: `${badgeColor}22`,
                color: badgeColor,
                border: `1px solid ${badgeColor}44`,
                letterSpacing: '0.3px',
                textTransform: 'uppercase',
              }}
            >
              {badge}
            </span>
          )}
        </div>

        {/* Animated Chevron */}
        <motion.span
          animate={{ rotate: isOpen ? 180 : 0 }}
          transition={{ duration: 0.2 }}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: '#94A3B8',
            fontSize: 11,
          }}
        >
          ▼
        </motion.span>
      </button>

      {/* Collapsible Content */}
      <AnimatePresence initial={false}>
        {isOpen && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            style={{ overflow: 'hidden' }}
          >
            <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 12 }}>
              {children}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

interface EngineItem {
  id: string;
  label: string;
  vram_mb: number;
  recommended: boolean;
  priority: string;
  description: string;
  safety: 'safe' | 'caution' | 'high_vram' | 'zero_vram' | string;
}

interface HardwareProfile {
  vram_gb: number;
  tier: string;
  gpu_name: string;
}

const FALLBACK_ENGINES: EngineItem[] = [
  {
    id: 'birefnet_general',
    label: 'BiRefNet General (Preserves Plinth/Base)',
    vram_mb: 1800,
    recommended: true,
    priority: 'Phase 1',
    safety: 'safe',
    description: 'Preserves structural plinths, intricate flowers, and hard contact edges without treating them as floor.',
  },
  {
    id: 'studio_delta',
    label: 'Studio Color-Delta (Monochrome Fallback)',
    vram_mb: 0,
    recommended: false,
    priority: 'Phase 1',
    safety: 'zero_vram',
    description: 'Zero VRAM (CPU/NumPy). Perceptual LAB Delta-E floodfill for studio backdrops.',
  },
  {
    id: 'hybrid_rmbg_sam21',
    label: 'Hybrid: RMBG-1.4 + SAM 2.1 Refiner',
    vram_mb: 1500,
    recommended: false,
    priority: 'Phase 1',
    safety: 'safe',
    description: 'Fast salient matting with SAM 2.1 boundary refinement.',
  },
  {
    id: 'grounded_sam21',
    label: 'Grounded SAM 2.1 (Multi-Part Union)',
    vram_mb: 3200,
    recommended: false,
    priority: 'Phase 1',
    safety: 'caution',
    description: 'Multi-region prompt union for scenes with figures + separate platforms.',
  },
  {
    id: 'mobilesam',
    label: 'MobileSAM (Real-Time Preview)',
    vram_mb: 400,
    recommended: false,
    priority: 'Phase 2',
    safety: 'safe',
    description: 'Ultra-low latency (<100ms) interactive preview engine.',
  },
  {
    id: 'depth_guided',
    label: 'Depth-Guided Cut (Depth Anything v2)',
    vram_mb: 1200,
    recommended: false,
    priority: 'Phase 2',
    safety: 'safe',
    description: 'Disparity-plane thresholding separating 3D subjects from backdrops.',
  },
  {
    id: 'rmbg_standard',
    label: 'RMBG-1.4 (Fast Salient Matting)',
    vram_mb: 800,
    recommended: false,
    priority: 'Legacy',
    safety: 'safe',
    description: 'Standard salient object detection.',
  },
  {
    id: 'sam3',
    label: 'SAM 3 (Concept Segmenter)',
    vram_mb: 4500,
    recommended: false,
    priority: 'Phase 3',
    safety: 'high_vram',
    description: 'Open-vocabulary concept extraction with presence verification.',
  },
  {
    id: 'samurai',
    label: 'SAMURAI (Turntable Video Tracking)',
    vram_mb: 3800,
    recommended: false,
    priority: 'Phase 3',
    safety: 'caution',
    description: 'Kinematic memory tracking for video and turntable multi-view sequences.',
  },
  {
    id: 'panoptic',
    label: 'Panoptic Parser (Mask2Former)',
    vram_mb: 2500,
    recommended: false,
    priority: 'Phase 3',
    safety: 'safe',
    description: 'Panoptic semantic category segmentation.',
  },
];

export const DevToolsModal: React.FC = () => {
  const {
    isDevModalOpen,
    setDevModalOpen,
    legacyGeneration,
    legacyLaser, setLegacyLaser,
    experimentalTools,
    setExperimentalTools,
    setLegacyGeneration,
    experimentalDocumentDock, setExperimentalDocumentDock,
    showBatchCornerButton,
    setShowBatchCornerButton,
    activeMethod,
    setActiveMethod,
    brushRadius,
    setBrushRadius,
    showWireframe,
    setWireframe,
    voxelResolution,
    setVoxelResolution,
    csgSegments,
    setCsgSegments,
    preserveUVs,
    setPreserveUVs,
    fluidEraser,
    fluidScreenSize,
    metrics,
    // Segmentation Lab state from store
    segEngine,
    setSegEngine,
    segMode,
    setSegMode,
    fillCavities,
    setFillCavities,
    stripShadows,
    setStripShadows,
    smoothBoundaries,
    setSmoothBoundaries,
    alphaThreshold,
    setAlphaThreshold,
    maxHoleArea,
    setMaxHoleArea,
    minIslandArea,
    setMinIslandArea,
    enableTieredSegmentation,
    setEnableTieredSegmentation,
    experimentalFusionAssembly,
    setExperimentalFusionAssembly,
  } = useDevStore();

  // Collapsible dropdown states - collapsed by default
  const [isEraserLabOpen, setEraserLabOpen] = useState(false);
  const [isSegLabOpen, setSegLabOpen] = useState(false);

  // Hardware & Engine Catalog
  const [hardware, setHardware] = useState<HardwareProfile | null>(null);
  const [engines, setEngines] = useState<EngineItem[]>(FALLBACK_ENGINES);

  // Fetch hardware info & engine list on mount
  useEffect(() => {
    fetch(`${API}/segmentation/engines`)
      .then((res) => {
        if (!res.ok) throw new Error('API unavailable');
        return res.json();
      })
      .then((data) => {
        if (data.hardware) setHardware(data.hardware);
        if (data.engines && Array.isArray(data.engines)) setEngines(data.engines);
      })
      .catch((err) => {
        console.warn('[DevTools] Could not load dynamic engine catalog:', err);
      });
  }, []);

  // Window-wide Draggable Position with LocalStorage Persistence
  const [position, setPosition] = useState<{ x: number; y: number } | null>(() => {
    try {
      const saved = localStorage.getItem('genie3d_devtools_pos');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
          const clampedX = Math.max(8, Math.min(window.innerWidth - 80, parsed.x));
          const clampedY = Math.max(8, Math.min(window.innerHeight - 60, parsed.y));
          return { x: clampedX, y: clampedY };
        }
      }
    } catch (_) {}
    return null;
  });

  const [isDragging, setIsDragging] = useState(false);
  const modalRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try {
      if (position) {
        localStorage.setItem('genie3d_devtools_pos', JSON.stringify(position));
      } else {
        localStorage.removeItem('genie3d_devtools_pos');
      }
    } catch (_) {}
  }, [position]);

  useEffect(() => {
    const handleResize = () => {
      setPosition((prev) => {
        if (!prev) return null;
        const clampedX = Math.max(8, Math.min(window.innerWidth - 80, prev.x));
        const clampedY = Math.max(8, Math.min(window.innerHeight - 60, prev.y));
        return { x: clampedX, y: clampedY };
      });
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const handleHeaderPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button')) return;

    e.preventDefault();
    setIsDragging(true);

    let startModalX = position?.x;
    let startModalY = position?.y;

    if (startModalX === undefined || startModalY === undefined) {
      if (modalRef.current) {
        const rect = modalRef.current.getBoundingClientRect();
        startModalX = rect.left;
        startModalY = rect.top;
      } else {
        startModalX = Math.max(16, window.innerWidth - 384);
        startModalY = 48;
      }
    }

    const mouseStartX = e.clientX;
    const mouseStartY = e.clientY;
    const originX = startModalX;
    const originY = startModalY;

    const handlePointerMove = (ev: PointerEvent) => {
      ev.preventDefault();
      const dx = ev.clientX - mouseStartX;
      const dy = ev.clientY - mouseStartY;

      const modalWidth = modalRef.current?.offsetWidth || 360;
      const nextX = Math.max(8, Math.min(window.innerWidth - Math.min(100, modalWidth), originX + dx));
      const nextY = Math.max(8, Math.min(window.innerHeight - 60, originY + dy));

      setPosition({ x: nextX, y: nextY });
    };

    const handlePointerUp = () => {
      setIsDragging(false);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
  };

  const selectedEngineMeta = engines.find((e) => e.id === segEngine) || engines[0];

  if (!isDevModalOpen) return null;

  return (
    <AnimatePresence>
      <motion.div
        ref={modalRef}
        initial={{ opacity: 0, scale: 0.97 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.97 }}
        transition={{ duration: 0.15 }}
        style={{
          position: 'fixed',
          top: position ? `${position.y}px` : 48,
          left: position ? `${position.x}px` : undefined,
          right: position ? undefined : 24,
          width: 360,
          maxHeight: 'calc(100vh - 80px)',
          overflowY: 'auto',
          background: 'var(--popup-glass-background)',
          backdropFilter: 'var(--popup-glass-filter)',
          WebkitBackdropFilter: 'var(--popup-glass-filter)',
          border: isDragging ? '1px solid rgba(56, 189, 248, 0.65)' : '1px solid rgba(148, 163, 184, 0.22)',
          borderRadius: 12,
          boxShadow: isDragging
            ? '0 25px 60px -10px rgba(0, 0, 0, 0.88), 0 0 24px rgba(56, 189, 248, 0.35)'
            : '0 20px 45px -10px rgba(0, 0, 0, 0.7), 0 0 0 1px rgba(56, 189, 248, 0.15)',
          padding: 14,
          zIndex: 9999,
          color: '#E2E8F0',
          fontSize: 12,
          fontFamily: 'Inter, ui-sans-serif, system-ui, -apple-system, sans-serif',
          userSelect: isDragging ? 'none' : 'auto',
          transition: isDragging ? 'none' : 'border-color 0.2s, box-shadow 0.2s',
        }}
      >
        {/* Header - Smoothly Draggable anywhere */}
        <div
          onPointerDown={handleHeaderPointerDown}
          onDoubleClick={() => setPosition(null)}
          title="Click and drag to move anywhere • Double-click to dock to corner"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            paddingBottom: 10,
            marginBottom: 12,
            cursor: isDragging ? 'grabbing' : 'grab',
            userSelect: 'none',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {/* Visual Grip Handle Dots */}
            <div
              style={{
                display: 'flex',
                gap: 2,
                opacity: isDragging ? 1 : 0.45,
                transition: 'opacity 0.2s',
              }}
              title="Drag Handle"
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <div style={{ width: 3, height: 3, borderRadius: '50%', background: isDragging ? '#38BDF8' : '#94A3B8' }} />
                <div style={{ width: 3, height: 3, borderRadius: '50%', background: isDragging ? '#38BDF8' : '#94A3B8' }} />
                <div style={{ width: 3, height: 3, borderRadius: '50%', background: isDragging ? '#38BDF8' : '#94A3B8' }} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <div style={{ width: 3, height: 3, borderRadius: '50%', background: isDragging ? '#38BDF8' : '#94A3B8' }} />
                <div style={{ width: 3, height: 3, borderRadius: '50%', background: isDragging ? '#38BDF8' : '#94A3B8' }} />
                <div style={{ width: 3, height: 3, borderRadius: '50%', background: isDragging ? '#38BDF8' : '#94A3B8' }} />
              </div>
            </div>

            <div
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: '#38BDF8',
                boxShadow: '0 0 8px #38BDF8',
              }}
            />
            <span style={{ fontWeight: 700, color: '#F1F5F9', letterSpacing: '0.3px', fontSize: 13 }}>
              Developer Tools
            </span>
            <span
              style={{
                fontSize: 9.5,
                fontWeight: 600,
                padding: '1px 5px',
                borderRadius: 4,
                background: 'rgba(56, 189, 248, 0.12)',
                color: '#38BDF8',
                border: '1px solid rgba(56, 189, 248, 0.25)',
              }}
            >
              LABS
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {position && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setPosition(null);
                }}
                title="Dock back to top-right corner"
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: '#94A3B8',
                  cursor: 'pointer',
                  fontSize: 12,
                  padding: '2px 5px',
                  borderRadius: 4,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  transition: 'color 0.15s, background 0.15s',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.color = '#38BDF8';
                  e.currentTarget.style.background = 'rgba(56, 189, 248, 0.1)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.color = '#94A3B8';
                  e.currentTarget.style.background = 'transparent';
                }}
              >
                ↺
              </button>
            )}

            <button
              type="button"
              onClick={() => setDevModalOpen(false)}
              style={{
                background: 'transparent',
                border: 'none',
                color: '#94A3B8',
                cursor: 'pointer',
                fontSize: 14,
                padding: '2px 6px',
                borderRadius: 4,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.color = '#FFFFFF')}
              onMouseLeave={(e) => (e.currentTarget.style.color = '#94A3B8')}
            >
              ✕
            </button>
          </div>
        </div>

        {/* Collapsible Dropdown List */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>

          <fieldset style={{ margin: 0, padding: '10px 12px', border: '1px solid rgba(148, 163, 184, .18)', borderRadius: 8 }}>
            <legend style={{ color: '#cbd5e1', fontSize: 12, fontWeight: 600, padding: '0 4px' }}>UI toggles</legend>
            <label style={{ display: 'block', color: '#cbd5e1', fontSize: 12, marginBottom: 12 }}>
              <input type="checkbox" checked={experimentalDocumentDock} onChange={event => setExperimentalDocumentDock(event.target.checked)} />
              Experimental Document Dock
            </label>
            <label style={{ display: 'block', color: '#cbd5e1', fontSize: 12, marginBottom: 12 }}>
              <input type="checkbox" checked={legacyLaser} onChange={event => setLegacyLaser(event.target.checked)} />
              Use legacy laser animation
              <span style={{ display: 'block', color: '#94a3b8', marginTop: 4 }}>
                Replaces liquid metal on the next Generate 3D run. Remembered on this device.
              </span>
            </label>
            <label style={{ color: '#cbd5e1', fontSize: 12 }}>
              <input type="checkbox" checked={showBatchCornerButton}
                onChange={event => setShowBatchCornerButton(event.target.checked)} />
              Show corner Batch processing button
              <span style={{ display: 'block', color: '#94a3b8', marginTop: 4 }}>Hidden by default. Batch processing is always available in Connections. Changes apply for this session only.</span>
            </label>
          </fieldset>

          <label style={{ color: '#cbd5e1', fontSize: 12 }}>
            <input type="checkbox" checked={legacyGeneration}
              onChange={event => setLegacyGeneration(event.target.checked)} />
            Show legacy generation architectures and candidate inspection
          </label>

          <label style={{ color: '#cbd5e1', fontSize: 12 }}>
            <input type="checkbox" checked={experimentalTools}
              onChange={event => setExperimentalTools(event.target.checked)} />
            Show experimental tools
            <span style={{ display: 'block', color: '#94a3b8', marginTop: 4 }}>Cookie Cutter, experimental mesh settings, and Send to Printer.</span>
          </label>

          <label style={{ color: '#cbd5e1', fontSize: 12 }}>
            <input type="checkbox" checked={experimentalFusionAssembly}
              onChange={event => setExperimentalFusionAssembly(event.target.checked)} />
            Enable experimental reconstruction assembly
            <span style={{ display: 'block', color: '#94a3b8', marginTop: 4 }}>Adds assembly to Advanced inspection. Normal generation preserves its registered source.</span>
          </label>

          {/* ── 1. Genie3D Eraser Lab Dropdown ────────────────────────── */}
          <CollapsibleDropdown
            title="Genie3D Eraser Lab"
            badge={activeMethod === 'manifold-csg' ? 'CSG' : activeMethod === 'voxel-sdf' ? 'SDF' : 'CLIP'}
            badgeColor="#38BDF8"
            icon="🧽"
            isOpen={isEraserLabOpen}
            onToggle={() => setEraserLabOpen(!isEraserLabOpen)}
          >
            {/* Eraser Engine Selection */}
            <div>
              <label style={{ display: 'block', color: '#94A3B8', marginBottom: 5, fontSize: 11, fontWeight: 500 }}>
                Eraser Engine
              </label>
              <select
                value={activeMethod}
                onChange={(e) => setActiveMethod(e.target.value as EraserMethod)}
                style={{
                  width: '100%',
                  background: 'rgba(30, 41, 59, 0.8)',
                  border: '1px solid rgba(148, 163, 184, 0.3)',
                  borderRadius: 6,
                  padding: '6px 10px',
                  color: '#F1F5F9',
                  fontSize: 12,
                  outline: 'none',
                  cursor: 'pointer',
                }}
              >
                <option value="manifold-csg">Method A: Exact Manifold CSG (WASM)</option>
                <option value="voxel-sdf">Method B: Volumetric SDF (SurfaceNets)</option>
                <option value="dynamic-clip">Method C: Dynamic Mesh Clip & Cap</option>
              </select>
            </div>

            {/* Brush Radius Slider */}
            <FluidEraserControls />
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4, fontSize: 11 }}>
                <span style={{ color: '#94A3B8', fontWeight: 500 }}>{fluidEraser && fluidScreenSize && activeMethod === 'manifold-csg' ? 'Screen diameter' : 'Brush Radius'}</span>
                <span style={{ fontFamily: 'monospace', color: '#38BDF8' }}>{fluidEraser && fluidScreenSize && activeMethod === 'manifold-csg' ? `${Math.round(brushRadius * 400)} px` : brushRadius.toFixed(2)}</span>
              </div>
              <input
                type="range"
                min="0.02"
                max="0.60"
                step="0.01"
                value={brushRadius}
                onChange={(e) => setBrushRadius(parseFloat(e.target.value))}
                style={{
                  width: '100%',
                  accentColor: '#38BDF8',
                  cursor: 'pointer',
                }}
              />
            </div>

            {/* Engine Parameters */}
            {activeMethod === 'voxel-sdf' && (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4, fontSize: 11 }}>
                  <span style={{ color: '#94A3B8', fontWeight: 500 }}>Voxel Resolution</span>
                  <span style={{ fontFamily: 'monospace', color: '#A78BFA' }}>{voxelResolution}³</span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
                  {[32, 64, 128].map((res) => (
                    <button
                      key={res}
                      onClick={() => setVoxelResolution(res)}
                      style={{
                        padding: '4px 0',
                        borderRadius: 4,
                        border: `1px solid ${voxelResolution === res ? '#A78BFA' : 'rgba(148, 163, 184, 0.2)'}`,
                        background: voxelResolution === res ? 'rgba(167, 139, 250, 0.2)' : 'rgba(30, 41, 59, 0.6)',
                        color: voxelResolution === res ? '#DDD6FE' : '#94A3B8',
                        fontSize: 11,
                        cursor: 'pointer',
                        fontWeight: voxelResolution === res ? 600 : 400,
                      }}
                    >
                      {res}³
                    </button>
                  ))}
                </div>
              </div>
            )}

            {activeMethod === 'manifold-csg' && (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4, fontSize: 11 }}>
                  <span style={{ color: '#94A3B8', fontWeight: 500 }}>{fluidEraser ? 'Legacy sphere segments' : 'Tool Sphere Segments'}</span>
                  <span style={{ fontFamily: 'monospace', color: '#38BDF8' }}>{csgSegments}</span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: 4 }}>
                  {[8, 12, 16, 24].map((segs) => (
                    <button
                      key={segs}
                      onClick={() => setCsgSegments(segs)}
                      style={{
                        padding: '4px 0',
                        borderRadius: 4,
                        border: `1px solid ${csgSegments === segs ? '#38BDF8' : 'rgba(148, 163, 184, 0.2)'}`,
                        background: csgSegments === segs ? 'rgba(56, 189, 248, 0.2)' : 'rgba(30, 41, 59, 0.6)',
                        color: csgSegments === segs ? '#BAE6FD' : '#94A3B8',
                        fontSize: 11,
                        cursor: 'pointer',
                        fontWeight: csgSegments === segs ? 600 : 400,
                      }}
                    >
                      {segs}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Display Wireframe & Preserve UVs */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7, paddingTop: 2 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={showWireframe}
                  onChange={(e) => setWireframe(e.target.checked)}
                  style={{ accentColor: '#38BDF8', cursor: 'pointer' }}
                />
                <span style={{ fontSize: 11, color: '#CBD5E1' }}>Display Wireframe Overlay</span>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={preserveUVs}
                  onChange={(e) => setPreserveUVs(e.target.checked)}
                  style={{ accentColor: '#38BDF8', cursor: 'pointer' }}
                />
                <span style={{ fontSize: 11, color: '#CBD5E1' }}>Preserve Texture UV Attributes</span>
              </label>
            </div>

            {/* Diagnostics Section */}
            <MeshDiagnostics metrics={metrics} />
          </CollapsibleDropdown>

          {/* ── 2. Segmentation Lab Dropdown ────────────────────────────── */}
          <CollapsibleDropdown
            title="Genie3D Segmentation Lab"
            badge={
              hardware
                ? `${hardware.vram_gb} GB VRAM`
                : 'RTX 4060 (8 GB)'
            }
            badgeColor={
              selectedEngineMeta?.safety === 'caution'
                ? '#F59E0B'
                : selectedEngineMeta?.safety === 'zero_vram'
                ? '#38BDF8'
                : '#10B981'
            }
            icon="🪄"
            isOpen={isSegLabOpen}
            onToggle={() => setSegLabOpen(!isSegLabOpen)}
          >
            {/* Hardware Profile Banner */}
            <div
              style={{
                fontSize: 11,
                color: '#CBD5E1',
                background: 'rgba(30, 41, 59, 0.7)',
                border: '1px solid rgba(148, 163, 184, 0.25)',
                borderRadius: 6,
                padding: '7px 10px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 13 }}>💻</span>
                <div>
                  <div style={{ fontWeight: 600, color: '#F1F5F9' }}>
                    {hardware?.gpu_name || 'NVIDIA GeForce RTX 4060 Laptop GPU'}
                  </div>
                  <div style={{ fontSize: 9.5, color: '#94A3B8' }}>
                    Total VRAM: {hardware?.vram_gb ? `${hardware.vram_gb} GB` : '8.0 GB'} • Tier: {hardware?.tier || 'Budget/Balanced'}
                  </div>
                </div>
              </div>
              <span
                style={{
                  fontSize: 9.5,
                  fontWeight: 600,
                  padding: '2px 6px',
                  borderRadius: 4,
                  background: 'rgba(16, 185, 129, 0.15)',
                  color: '#10B981',
                  border: '1px solid rgba(16, 185, 129, 0.3)',
                }}
              >
                Safe Mode Active
              </span>
            </div>

            {/* Experimental: Progressive 4-Tier Ingestion Toggle */}
            <div
              style={{
                fontSize: 11,
                background: enableTieredSegmentation ? 'rgba(56, 189, 248, 0.08)' : 'rgba(15, 23, 42, 0.5)',
                border: enableTieredSegmentation
                  ? '1px solid rgba(56, 189, 248, 0.35)'
                  : '1px solid rgba(148, 163, 184, 0.2)',
                borderRadius: 6,
                padding: '8px 10px',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                transition: 'all 0.2s ease',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={enableTieredSegmentation}
                    onChange={(e) => setEnableTieredSegmentation(e.target.checked)}
                    style={{
                      width: 14,
                      height: 14,
                      accentColor: '#38BDF8',
                      cursor: 'pointer',
                    }}
                  />
                  <span style={{ fontWeight: 600, color: enableTieredSegmentation ? '#38BDF8' : '#F1F5F9', fontSize: 11 }}>
                    Experimental: Progressive Tiered Auto-Selection
                  </span>
                </label>
                <span
                  style={{
                    fontSize: 8.5,
                    fontWeight: 700,
                    letterSpacing: '0.5px',
                    padding: '1px 5px',
                    borderRadius: 3,
                    background: enableTieredSegmentation ? 'rgba(56, 189, 248, 0.2)' : 'rgba(148, 163, 184, 0.15)',
                    color: enableTieredSegmentation ? '#38BDF8' : '#94A3B8',
                    border: enableTieredSegmentation ? '1px solid rgba(56, 189, 248, 0.3)' : '1px solid rgba(148, 163, 184, 0.2)',
                    textTransform: 'uppercase',
                  }}
                >
                  {enableTieredSegmentation ? 'Active' : 'Experimental'}
                </span>
              </div>
              <div style={{ fontSize: 9.5, color: '#94A3B8', lineHeight: 1.4, paddingLeft: 21 }}>
                Runs Tier 0 heuristic scan, Tier 1 fast proposal, and ROI crop bounding box. When disabled (default), standard full-canvas segmentation runs using the Active Engine below.
              </div>
            </div>

            {/* Engine Selection */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5 }}>
                <label style={{ color: '#94A3B8', fontSize: 11, fontWeight: 500 }}>
                  Active Segmentation Engine
                </label>
                <span
                  style={{
                    fontSize: 9.5,
                    fontFamily: 'monospace',
                    color: selectedEngineMeta?.vram_mb === 0 ? '#38BDF8' : '#A78BFA',
                  }}
                >
                  {selectedEngineMeta?.vram_mb === 0 ? '0 MB (CPU)' : `~${selectedEngineMeta?.vram_mb} MB VRAM`}
                </span>
              </div>
              <select
                value={segEngine}
                onChange={(e) => setSegEngine(e.target.value)}
                style={{
                  width: '100%',
                  background: 'rgba(30, 41, 59, 0.9)',
                  border: '1px solid rgba(148, 163, 184, 0.35)',
                  borderRadius: 6,
                  padding: '7px 10px',
                  color: '#F1F5F9',
                  fontSize: 11.5,
                  outline: 'none',
                  cursor: 'pointer',
                }}
              >
                {engines.map((eng) => (
                  <option key={eng.id} value={eng.id}>
                    {eng.label} [{eng.vram_mb === 0 ? '0 MB' : `${eng.vram_mb} MB`}] {eng.recommended ? '★ Recommended' : ''} {eng.safety === 'caution' ? '⚠️' : ''}
                  </option>
                ))}
              </select>
            </div>

            {/* Engine Information & VRAM Safety Card */}
            <div
              style={{
                fontSize: 10.5,
                background: 'rgba(15, 23, 42, 0.6)',
                border: '1px solid rgba(167, 139, 250, 0.25)',
                borderRadius: 6,
                padding: '8px 10px',
                lineHeight: 1.45,
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontWeight: 600, color: '#DDD6FE' }}>
                  {selectedEngineMeta?.priority} Architecture
                </span>
                <span
                  style={{
                    fontSize: 9,
                    fontWeight: 700,
                    padding: '1px 5px',
                    borderRadius: 3,
                    background:
                      selectedEngineMeta?.safety === 'caution'
                        ? 'rgba(245, 158, 11, 0.2)'
                        : selectedEngineMeta?.safety === 'zero_vram'
                        ? 'rgba(56, 189, 248, 0.2)'
                        : 'rgba(16, 185, 129, 0.2)',
                    color:
                      selectedEngineMeta?.safety === 'caution'
                        ? '#F59E0B'
                        : selectedEngineMeta?.safety === 'zero_vram'
                        ? '#38BDF8'
                        : '#10B981',
                  }}
                >
                  {selectedEngineMeta?.safety === 'caution'
                    ? 'Caution (Paged VRAM)'
                    : selectedEngineMeta?.safety === 'zero_vram'
                    ? 'Zero VRAM (Deterministic)'
                    : 'Safe for 8GB GPU'}
                </span>
              </div>
              <div style={{ color: '#94A3B8' }}>{selectedEngineMeta?.description}</div>
              <div style={{ fontSize: 9.5, color: '#38BDF8', marginTop: 2, display: 'flex', alignItems: 'center', gap: 4 }}>
                <span>⚡</span>
                <span>Auto-evicts from VRAM before Hunyuan3D-2.1 starts shapegen.</span>
              </div>
            </div>

            {/* Selection Mode */}
            <div>
              <label style={{ display: 'block', color: '#94A3B8', marginBottom: 5, fontSize: 11, fontWeight: 500 }}>
                Object Extraction Strategy
              </label>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                {[
                  { id: 'whole-object', label: 'Solid Subject (Prune Floor)' },
                  { id: 'multi-part', label: 'Part Union (Allow Multi-Part)' },
                ].map(({ id, label }) => (
                  <button
                    key={id}
                    onClick={() => setSegMode(id as ExtractionStrategy)}
                    style={{
                      padding: '5px 4px',
                      borderRadius: 4,
                      border: `1px solid ${segMode === id ? '#A78BFA' : 'rgba(148, 163, 184, 0.2)'}`,
                      background: segMode === id ? 'rgba(167, 139, 250, 0.2)' : 'rgba(30, 41, 59, 0.6)',
                      color: segMode === id ? '#DDD6FE' : '#94A3B8',
                      fontSize: 10.5,
                      cursor: 'pointer',
                      fontWeight: segMode === id ? 600 : 400,
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* Regularization & Glare Recovery Toggles */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7, paddingTop: 2 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={fillCavities}
                  onChange={(e) => setFillCavities(e.target.checked)}
                  style={{ accentColor: '#A78BFA', cursor: 'pointer' }}
                />
                <div>
                  <span style={{ fontSize: 11, color: '#CBD5E1', display: 'block' }}>
                    Fill Enclosed Cavities & Specular Glares
                  </span>
                  <span style={{ fontSize: 9.5, color: '#64748B', display: 'block' }}>
                    Seals inner ear cavities (Eevee) and porcelain highlight voids
                  </span>
                </div>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={stripShadows}
                  onChange={(e) => setStripShadows(e.target.checked)}
                  style={{ accentColor: '#A78BFA', cursor: 'pointer' }}
                />
                <div>
                  <span style={{ fontSize: 11, color: '#CBD5E1', display: 'block' }}>
                    Strip Contact Floor Shadows
                  </span>
                  <span style={{ fontSize: 9.5, color: '#64748B', display: 'block' }}>
                    Eliminates faint ground contact smudges
                  </span>
                </div>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={smoothBoundaries}
                  onChange={(e) => setSmoothBoundaries(e.target.checked)}
                  style={{ accentColor: '#A78BFA', cursor: 'pointer' }}
                />
                <div>
                  <span style={{ fontSize: 11, color: '#CBD5E1', display: 'block' }}>
                    Morphological Contour Smoothing
                  </span>
                  <span style={{ fontSize: 9.5, color: '#64748B', display: 'block' }}>
                    Removes ragged edge staircase artifacts
                  </span>
                </div>
              </label>
            </div>

            {/* Threshold Sliders */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 2 }}>
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 3, fontSize: 11 }}>
                  <span style={{ color: '#94A3B8', fontWeight: 500 }}>Alpha Floor Cutoff</span>
                  <span style={{ fontFamily: 'monospace', color: '#A78BFA' }}>{alphaThreshold} / 255</span>
                </div>
                <input
                  type="range"
                  min="4"
                  max="64"
                  step="2"
                  value={alphaThreshold}
                  onChange={(e) => setAlphaThreshold(parseInt(e.target.value, 10))}
                  style={{ width: '100%', accentColor: '#A78BFA', cursor: 'pointer' }}
                />
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 3, fontSize: 11 }}>
                  <span style={{ color: '#94A3B8', fontWeight: 500 }}>Max Enclosed Hole Area</span>
                  <span style={{ fontFamily: 'monospace', color: '#A78BFA' }}>{maxHoleArea} px</span>
                </div>
                <input
                  type="range"
                  min="1000"
                  max="100000"
                  step="1000"
                  value={maxHoleArea}
                  onChange={(e) => setMaxHoleArea(parseInt(e.target.value, 10))}
                  style={{ width: '100%', accentColor: '#A78BFA', cursor: 'pointer' }}
                />
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 3, fontSize: 11 }}>
                  <span style={{ color: '#94A3B8', fontWeight: 500 }}>Floor Island Pruning (Min Area)</span>
                  <span style={{ fontFamily: 'monospace', color: '#A78BFA' }}>{minIslandArea} px</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="5000"
                  step="100"
                  value={minIslandArea}
                  onChange={(e) => setMinIslandArea(parseInt(e.target.value, 10))}
                  style={{ width: '100%', accentColor: '#A78BFA', cursor: 'pointer' }}
                />
              </div>
            </div>

            {/* Live Mask Diagnostics Card */}
            <div
              style={{
                background: 'rgba(30, 41, 59, 0.5)',
                borderRadius: 6,
                border: '1px solid rgba(148, 163, 184, 0.15)',
                padding: '8px 10px',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                fontSize: 10.5,
              }}
            >
              <div style={{ fontWeight: 600, color: '#A78BFA', marginBottom: 2 }}>
                Mask Topology Verification
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', color: '#94A3B8' }}>
                <span>Cavity Filling:</span>
                <span style={{ color: fillCavities ? '#10B981' : '#F59E0B', fontFamily: 'monospace', fontWeight: 600 }}>
                  {fillCavities ? 'Active (Holes Enclosed)' : 'Disabled'}
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', color: '#94A3B8' }}>
                <span>Floor Blip Pruner:</span>
                <span style={{ color: '#38BDF8', fontFamily: 'monospace' }}>
                  {minIslandArea > 0 ? `Active (< ${minIslandArea} px)` : 'Pass-through'}
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', color: '#94A3B8' }}>
                <span>Handoff Disking Guard:</span>
                <span style={{ color: '#10B981', fontFamily: 'monospace' }}>
                  Alpha Zero-Pad & Center Active
                </span>
              </div>
            </div>
          </CollapsibleDropdown>

        </div>
      </motion.div>
    </AnimatePresence>
  );
};
