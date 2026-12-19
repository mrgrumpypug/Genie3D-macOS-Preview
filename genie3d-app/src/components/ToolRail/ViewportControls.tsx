import type { ReactNode, Ref } from 'react';
import { RedoIcon, UndoIcon } from '../icons/ModelingIcons';
import './modelingToolbar.css';

interface ToolButtonProps {
  id: string;
  label: string;
  tooltip: string;
  active: boolean;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}

export function ViewportToolButton({ id, label, tooltip, active, disabled, onClick, children }: ToolButtonProps) {
  return (
    <button type="button" className={`floating-tool-btn${active ? ' active' : ''}`}
      data-tool-btn data-tool-id={id} aria-label={label} aria-pressed={active}
      data-guide-anchor={id === 'sculpt' ? 'sculpt' : undefined}
      data-tooltip={disabled ? undefined : tooltip} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}

interface HistoryProps {
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}

export function ViewportHistory({ canUndo, canRedo, onUndo, onRedo }: HistoryProps) {
  return (
    <>
      <div className="ctx-group" data-guide-anchor="edit-history">
        <button type="button" className="ctx-btn ctx-btn--icon" disabled={!canUndo}
          onClick={onUndo} aria-label="Undo" data-tooltip="Undo (Ctrl+Z)">
          <UndoIcon size={14} />
        </button>
        <button type="button" className="ctx-btn ctx-btn--icon" disabled={!canRedo}
          onClick={onRedo} aria-label="Redo" data-tooltip="Redo (Ctrl+Y)">
          <RedoIcon size={14} />
        </button>
      </div>
      <div className="ctx-divider" aria-hidden="true" />
    </>
  );
}

interface RegenerateProps {
  pickerRef: Ref<HTMLDivElement>;
  open: boolean;
  pickerLabel: string;
  pickerTooltip: string;
  onToggle: () => void;
  onRegenerate: () => void;
  busyLabel?: string;
  disabled: boolean;
  missingSource?: boolean;
  children: ReactNode;
}

/** Each view owns its menu, including focus, dismissal and the generation request. */
export function ViewportRegenerate({
  pickerRef, open, pickerLabel, pickerTooltip, onToggle, onRegenerate, busyLabel, disabled, missingSource, children,
}: RegenerateProps) {
  return (
    <div ref={pickerRef} className="viewport-primary viewport-regenerate" aria-busy={!!busyLabel}>
      <button type="button" disabled={disabled || missingSource} onClick={onRegenerate}
        aria-label={busyLabel || 'Regenerate'} data-tooltip="Regenerate">
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5" />
          <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5" />
        </svg>
        <span>{busyLabel ? busyLabel + '…' : 'Regenerate'}</span>
      </button>
      <button type="button" aria-label={pickerLabel} aria-expanded={open}
        disabled={disabled} data-tooltip={pickerTooltip} onClick={onToggle}>
        <svg aria-hidden="true" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {children}
    </div>
  );
}
