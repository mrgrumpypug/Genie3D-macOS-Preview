import React, { useState, useEffect, useRef, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type { ModelPreflightInfo, PreflightResponse } from '../types/model_manifest';
import { useDevStore } from '../store/useDevStore';
import { ModelInstaller } from './ModelInstaller';
import { ModelMenuCascade } from './ModelMenuCascade';
import { ReferenceInstructionsDialog } from './ReferenceInstructionsDialog';
import { readInstructions } from './referenceInstructions';

const API = 'http://127.0.0.1:8765';

export interface ViewOption {
  id: string;
  label: string;
  desc?: string;
}

export const VIEW_OPTIONS: ViewOption[] = [
  { id: 'auto', label: 'Auto (3/4)', desc: 'Geometric 3/4 reconstruction angle' },
  { id: 'three_quarter', label: 'Front 3/4', desc: 'Controlled 35° front three-quarter view' },
  { id: 'front', label: 'Front', desc: 'Orthographic direct frontal view' },
  { id: 'side', label: 'Side Profile', desc: 'Orthographic lateral profile view' },
  { id: 'rear_three_quarter', label: 'Rear 3/4', desc: 'Controlled 145° rear three-quarter view' },
];

export interface ModelPickerProps {
  selectedModelId: string;
  onSelectModel: (modelId: string) => void;
  disabled?: boolean;
  viewMode?: string;
  onSelectViewMode?: (viewMode: string) => void;
  onOpenModelManager?: () => void;
  onDownloadModel?: (modelId: string) => void;
  dropdownPlacement?: 'top' | 'bottom';
  dropdownAlign?: 'left' | 'right';
  intakeMode?: 'single' | 'multi' | 'cutter';
  singlePhotoStaged?: boolean;
  onAvailableModels?: (models: { id: string; label: string }[]) => void;
}

export const ModelPicker: React.FC<ModelPickerProps> = ({
  selectedModelId,
  onSelectModel,
  disabled = false,
  viewMode = 'auto',
  onSelectViewMode,
  onOpenModelManager,
  onDownloadModel,
  dropdownPlacement = 'top',
  dropdownAlign,
  intakeMode = 'single',
  singlePhotoStaged = false,
  onAvailableModels,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [menuEpoch, setMenuEpoch] = useState(0);
  const [editingInstructions, setEditingInstructions] = useState(false);
  const [guidance, setGuidance] = useState<'On' | 'Off'>();
  const [installerModelId, setInstallerModelId] = useState<string | null>(null);
  const legacyGeneration = useDevStore(state => state.legacyGeneration);
  const [models, setModels] = useState<ModelPreflightInfo[]>([]);
  const [totalVramGb, setTotalVramGb] = useState<number>(8);

  const containerRef = useRef<HTMLDivElement>(null);
  // Fetch dynamic preflight status from FastAPI backend
  const fetchPreflight = useCallback(async () => {
    try {
      const res = await fetch(`${API}/models/preflight?active_model=${selectedModelId}`);
      if (!res.ok) return;
      const data: PreflightResponse = await res.json();
      if (data && Array.isArray(data.models) && data.models.length > 0) {
        // Also hide retired entries from an older, still-running backend.
        setModels(data.models.filter(model => model.id !== 'llada-image-turbo'));
        if (data.total_vram_mb) {
          setTotalVramGb(Math.round(data.total_vram_mb / 1024));
        }
      }
    } catch {
      // Backend not running or offline; keep safe default models
    }
  }, [selectedModelId]);

  useEffect(() => {
    if (selectedModelId === 'llada-image-turbo') {
      localStorage.setItem('genie3d:selected_model', 'flux2-klein-4b');
      onSelectModel('flux2-klein-4b');
    }
  }, [selectedModelId, onSelectModel]);

  useEffect(() => {
    fetchPreflight();
  }, [fetchPreflight]);

  // Refetch when dropdown opens
  useEffect(() => {
    if (isOpen) {
      fetchPreflight();
    }
  }, [isOpen, fetchPreflight]);

  const handleGearClick = () => {
    if (onOpenModelManager) {
      onOpenModelManager();
    } else {
      setInstallerModelId(models.some(model => model.id === selectedModelId) ? selectedModelId : models[0]?.id || '');
    }
    setIsOpen(false);
  };

  const isMultiReconstruction = (m: ModelPreflightInfo) => {
    return !!(
      m.manifest.capabilities.arbitrary_multiview_reconstruction ||
      m.manifest.capabilities.unordered_photos_to_mesh
    );
  };

  const visibleModels = models.filter(m => {
    if (intakeMode === 'cutter') return Boolean(m.manifest.capabilities.text_to_image);
    if (intakeMode === 'multi') return false;
    return !isMultiReconstruction(m);
  });

  const activeModel = visibleModels.find(m => m.id === selectedModelId) || visibleModels[0];
  const activeHasWarning = activeModel?.status === 'Tight' || activeModel?.status === 'Offloaded';

  useEffect(() => {
    if (intakeMode !== 'cutter' || !models.length || models.some(model => model.id === selectedModelId && model.manifest.capabilities.text_to_image)) return;
    const fallback = models.find(model => model.manifest.capabilities.text_to_image && model.is_installed && model.adapter_available !== false && model.status !== 'Unsupported');
    if (fallback) onSelectModel(fallback.id);
  }, [intakeMode, models, selectedModelId, onSelectModel]);

  useEffect(() => {
    onAvailableModels?.(legacyGeneration || intakeMode === 'cutter' ? models.filter(model => {
      if (intakeMode === 'multi') return false;
      const multi = Boolean(model.manifest.capabilities.arbitrary_multiview_reconstruction || model.manifest.capabilities.unordered_photos_to_mesh);
      return model.is_installed && model.status !== 'Unsupported' && (intakeMode === 'cutter' ? model.manifest.capabilities.text_to_image : !multi);
    }).map(model => ({ id: model.id, label: model.name })) : []);
  }, [models, legacyGeneration, intakeMode, onAvailableModels]);

  if (intakeMode === 'multi') return null;

  // The reference model and view are regular composer settings. Only the
  // reconstruction architecture is controlled by the developer switch.
  return (
    <div ref={containerRef} className="model-picker-anchor" style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
      {/* Pill Selector Button */}
      <button
        type="button"
        aria-label={`${intakeMode === 'cutter' ? 'Cookie cutter image model' : 'Reference image model'}: ${activeModel?.name || selectedModelId}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={() => {
          if (!isOpen) {
            const saved = readInstructions();
            setGuidance(saved.text ? (saved.enabled ? 'On' : 'Off') : undefined);
            setMenuEpoch(value => value + 1);
          }
          setIsOpen(!isOpen);
        }}
        disabled={disabled}
        data-tooltip={isOpen ? undefined : `Model: ${(activeModel?.name || selectedModelId || 'Models unavailable')}${activeHasWarning ? ' (VRAM constrained)' : ''}`}
        data-tooltip-align="center"
        style={{
          height: 36,
          padding: '0 12px',
          borderRadius: 18,
          background: isOpen ? 'rgba(59, 130, 246, 0.14)' : 'rgba(255, 255, 255, 0.05)',
          border: `1px solid ${isOpen ? 'rgba(96, 165, 250, 0.35)' : 'rgba(255, 255, 255, 0.12)'}`,
          backdropFilter: 'blur(12px)',
          WebkitBackdropFilter: 'blur(12px)',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          cursor: disabled ? 'default' : 'pointer',
          color: 'var(--text-primary)',
          fontSize: 12,
          fontWeight: 500,
          transition: 'background-color .18s, border-color .18s, box-shadow .18s',
          boxShadow: isOpen ? '0 0 14px rgba(59, 130, 246, 0.25)' : 'none',
          userSelect: 'none',
        }}
        onMouseEnter={e => {
          if (!disabled && !isOpen) {
            e.currentTarget.style.background = 'rgba(255, 255, 255, 0.09)';
            e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.22)';
          }
        }}
        onMouseLeave={e => {
          if (!disabled && !isOpen) {
            e.currentTarget.style.background = 'rgba(255, 255, 255, 0.05)';
            e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.12)';
          }
        }}
      >
        {/* Exception indicator: only if constrained */}
        {activeHasWarning && (
          <svg
            width="11"
            height="11"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#f59e0b"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ flexShrink: 0 }}
          >
            <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
        )}

        {/* Model Name */}
        <span style={{ whiteSpace: 'nowrap', letterSpacing: '0.01em', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {(activeModel?.name || selectedModelId || 'Models unavailable')}
        </span>

        {/* Small Chevron Down */}
        <motion.svg
          animate={{ rotate: isOpen ? 180 : 0 }}
          transition={{ duration: 0.2 }}
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{ color: '#94a3b8', marginLeft: 1, flexShrink: 0 }}
        >
          <polyline points="6 9 12 15 18 9" />
        </motion.svg>
      </button>

      <AnimatePresence>{isOpen && <ModelMenuCascade key={menuEpoch} anchor={containerRef} placement={dropdownPlacement} align={dropdownAlign}
        snapshot={{ models: visibleModels.map(({ id, name, status, status_message, tested_vram_mb, is_installed, adapter_available }) =>
          ({ id, name, status, status_message, tested_vram_mb, is_installed, adapter_available })), selectedModelId, totalVramGb,
          intakeMode, singlePhotoStaged: singlePhotoStaged && !legacyGeneration, options: VIEW_OPTIONS, viewMode, guidance, instructionsOpen: false, viewOpen: false }}
        onClose={() => setIsOpen(false)}
        onAction={action => {
          if (action.type === 'open' && action.dialog === 'custom-instructions') {
            setIsOpen(false);
            setEditingInstructions(true);
            return;
          }
          if (action.type === 'manager') handleGearClick();
          if (action.type === 'view' && VIEW_OPTIONS.some(option => option.id === action.id)) { onSelectViewMode?.(action.id!); setIsOpen(false); }
          const model = visibleModels.find(model => model.id === action.id);
          if (!model || (action.type !== 'model' && action.type !== 'download')) return;
          if (!model.is_installed) {
            if (onDownloadModel && model.adapter_available !== false) onDownloadModel(model.id);
            else setInstallerModelId(model.id);
          } else if (action.type === 'model' && model.adapter_available !== false) {
            onSelectModel(model.id);
          }
          setIsOpen(false);
        }} />}</AnimatePresence>
      {editingInstructions && <ReferenceInstructionsDialog onClose={() => {
        setEditingInstructions(false);
        requestAnimationFrame(() => containerRef.current?.querySelector('button')?.focus());
      }} />}
      {installerModelId !== null && <ModelInstaller models={models} initialModelId={installerModelId}
        onClose={() => setInstallerModelId(null)} onInstalled={fetchPreflight} />}
    </div>
  );
};
