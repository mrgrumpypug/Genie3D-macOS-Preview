import React from 'react';
import {
  useActiveModelingSession,
  useModelingStore,
} from '../../features/modeling/useModelingStore';
import type { ModelingToolFamily } from '../../features/modeling/types';
import {
  AddShapeToolIcon,
  CombineToolIcon,
  CutToolIcon,
  NewSceneIcon,
  RepairToolIcon,
  ResetViewIcon,
  SculptToolIcon,
  SelectToolIcon,
  TransformToolIcon,
  WireframeIcon,
} from '../icons/ModelingIcons';
import { ViewportToolButton } from './ViewportControls';

interface ToolFamilyItem {
  id: Exclude<ModelingToolFamily, null>;
  label: string;
  tooltip: string;
  icon: React.ReactNode;
}

const PRIMARY_TOOLS: ToolFamilyItem[] = [
  {
    id: 'select',
    label: 'Select',
    tooltip: 'Select (V)',
    icon: <SelectToolIcon size={18} />,
  },
  {
    id: 'transform',
    label: 'Transform',
    tooltip: 'Transform (G)',
    icon: <TransformToolIcon size={18} />,
  },
  {
    id: 'add_shape',
    label: 'Add Shape',
    tooltip: 'Add Shape (A)',
    icon: <AddShapeToolIcon size={18} />,
  },
  {
    id: 'combine',
    label: 'Combine',
    tooltip: 'Combine / Boolean (B)',
    icon: <CombineToolIcon size={18} />,
  },
  {
    id: 'sculpt',
    label: 'Sculpt',
    tooltip: 'Sculpt Brushes (S)',
    icon: <SculptToolIcon size={20} />,
  },
  {
    id: 'cut',
    label: 'Cut',
    tooltip: 'Plane & Mesh Cut (C)',
    icon: <CutToolIcon size={18} />,
  },
  {
    id: 'repair',
    label: 'Repair',
    tooltip: 'Check & Repair Mesh (R)',
    icon: <RepairToolIcon size={18} />,
  },
];

export interface FloatingToolRailProps {
  disabled?: boolean;
  /** Optional controlled override; defaults to active modeling session's activeTool. */
  activeTool?: ModelingToolFamily;
  /** Optional controlled override; defaults to useModelingStore().setActiveTool. */
  onSelectTool?: (tool: ModelingToolFamily) => void;
  /** Secondary pill: New Empty Scene (scratch scene). */
  onNewEmptyScene?: () => void;
  /** Secondary pill: Wireframe toggle state & callback. */
  wireframe?: boolean;
  onToggleWireframe?: () => void;
  /** Secondary pill: Reset camera view callback. */
  onResetView?: () => void;
  className?: string;
  style?: React.CSSProperties;
}

export const FloatingToolRail: React.FC<FloatingToolRailProps> = ({
  disabled = false,
  activeTool: controlledActiveTool,
  onSelectTool,
  onNewEmptyScene,
  wireframe = false,
  onToggleWireframe,
  onResetView,
  className,
  style,
}) => {
  const session = useActiveModelingSession();
  const storeSetActiveTool = useModelingStore((s) => s.setActiveTool);

  const activeTool =
    controlledActiveTool !== undefined ? controlledActiveTool : session.activeTool;

  const handleToggleTool = (toolId: Exclude<ModelingToolFamily, null>) => {
    if (disabled) return;
    const nextTool: ModelingToolFamily = activeTool === toolId ? null : toolId;
    if (onSelectTool) {
      onSelectTool(nextTool);
    } else {
      storeSetActiveTool(nextTool);
    }
  };

  const hasSecondaryActions = Boolean(
    onNewEmptyScene || onToggleWireframe || onResetView
  );

  return (
    <div
      className={
        className ? `floating-tool-dock ${className}` : 'floating-tool-dock'
      }
      style={style}
    >
      {/* Primary Modeling Tool Families */}
      <div
        role="toolbar"
        aria-label="Modeling tools"
        aria-orientation="vertical"
        className="floating-tool-pill"
      >
        {PRIMARY_TOOLS.map(tool => (
          <ViewportToolButton key={tool.id} id={tool.id} label={tool.label} tooltip={tool.tooltip}
            active={activeTool === tool.id} disabled={disabled} onClick={() => handleToggleTool(tool.id)}>
            {tool.icon}
          </ViewportToolButton>
        ))}
      </div>

      {/* Viewport actions share the modeling tools' hit area and spacing. */}
      {hasSecondaryActions && (
        <div
          role="toolbar"
          aria-label="Viewport quick actions"
          aria-orientation="vertical"
          className="floating-tool-pill"
        >
          {onNewEmptyScene && (
            <button
              type="button"
              className="floating-tool-btn"
              aria-label="New Empty Scene"
              data-tooltip={disabled ? undefined : 'New Empty Scene'}
              disabled={disabled}
              onClick={onNewEmptyScene}
            >
              <NewSceneIcon size={18} />
            </button>
          )}
          {onToggleWireframe && (
            <button
              type="button"
              className={`floating-tool-btn${
                wireframe ? ' active' : ''
              }`}
              aria-label="Toggle Wireframe"
              aria-pressed={wireframe}
              data-tooltip={disabled ? undefined : 'Toggle Wireframe'}
              disabled={disabled}
              onClick={onToggleWireframe}
            >
              <WireframeIcon size={18} />
            </button>
          )}
          {onResetView && (
            <button
              type="button"
              className="floating-tool-btn"
              aria-label="Reset View"
              data-tooltip={disabled ? undefined : 'Reset View'}
              disabled={disabled}
              onClick={onResetView}
            >
              <ResetViewIcon size={18} />
            </button>
          )}
        </div>
      )}
    </div>
  );
};
