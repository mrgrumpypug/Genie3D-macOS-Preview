import { useState, type ReactNode } from 'react';
import { useToolStore } from '../../store/useToolStore';
import { ViewportToolButton } from './ViewportControls';

export function ToolRail({ disabled = false }: { disabled?: boolean }) {
  const { registeredTools, activeToolId, setActiveTool } = useToolStore();
  if (!registeredTools.length) return null;

  return (
    <div className="floating-tool-dock" data-guide-anchor="segment-tools">
      <div role="toolbar" aria-label="Image tools" aria-orientation="vertical" className="floating-tool-pill">
        {registeredTools.map(tool => (
          <ViewportToolButton key={tool.id} id={tool.id} label={tool.tooltip} tooltip={tool.tooltip}
            active={activeToolId === tool.id} disabled={disabled}
            onClick={() => setActiveTool(activeToolId === tool.id ? null : tool.id)}>
            {tool.label}
          </ViewportToolButton>
        ))}
      </div>
    </div>
  );
}

interface ToolOptionsProps {
  leftControls: ReactNode;
  emptyHint: ReactNode;
  disabled: boolean;
}

export function ToolOptionsBar({ leftControls, emptyHint, disabled }: ToolOptionsProps) {
  const { registeredTools, activeToolId, activeToolModeId, setActiveToolMode, toolOptions, setToolOption } = useToolStore();
  const tool = registeredTools.find(item => item.id === activeToolId);
  return (
    <div role="toolbar" aria-label="Active tool settings" className="modeling-context-bar image-context-bar">
      {leftControls}
      {!tool ? emptyHint : (
        <div className="ctx-group ctx-brush-controls">
          <div className="ctx-group ctx-brushes">
            <span className="image-tool-name">{tool.tooltip}</span>
            {tool.modes?.map(mode => (
              <button key={mode.id} type="button" className={`ctx-btn${activeToolModeId === mode.id ? ' active' : ''}`}
                aria-pressed={activeToolModeId === mode.id} data-tooltip={mode.tooltip}
                disabled={disabled} onClick={() => setActiveToolMode(mode.id)}>
                {mode.icon}{mode.label}
              </button>
            ))}
          </div>
          {tool.options && (
            <div className="ctx-group ctx-brush-settings">
              {tool.options.map(option => {
                const value = toolOptions[`${tool.id}:${option.id}`] ?? option.defaultValue;
                return (
                  <label key={option.id} className="ctx-slider-group">
                    {option.label}
                    <input
                      aria-label={option.label}
                      type={option.type === 'slider' ? 'range' : option.type === 'toggle' ? 'checkbox' : 'number'}
                      min={option.min} max={option.max} step={option.step} disabled={disabled}
                      checked={option.type === 'toggle' ? Boolean(value) : undefined}
                      value={value}
                      onChange={event => setToolOption(tool.id, option.id, option.type === 'toggle' ? event.target.checked : Number(event.target.value))}
                    />
                    {option.type !== 'toggle' && <output className="ctx-slider-value">{value}</output>}
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const hints: Record<string, string> = {
  lasso: 'Draw a loop around the subject to select it',
  'smart-brush': 'Brush over a part to add or subtract it',
  'brush-add': 'Drag to add to the mask · Hold Ctrl to erase',
  'brush-remove': 'Drag to erase part of the mask',
};

export function ImageToolHint({ hasFilmstrip }: { hasFilmstrip: boolean }) {
  const tool = useToolStore(s => s.registeredTools.find(item => item.id === s.activeToolId));
  const [visible, setVisible] = useState(true);
  if (!visible || !tool || !hints[tool.id]) return null;
  return (
    <div role="status" className="viewport-hint image-tool-hint"
      style={{ bottom: hasFilmstrip ? 116 : 20, animationDuration: '4.5s' }}
      onAnimationEnd={() => setVisible(false)}>
      <span>{tool.label}{hints[tool.id]}</span>
    </div>
  );
}
