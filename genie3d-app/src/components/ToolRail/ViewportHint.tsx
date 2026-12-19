import { useState } from 'react';
import type { ModelingToolFamily, TransformMode } from '../../features/modeling/types';
import {
  AddShapeToolIcon, CombineToolIcon, CutToolIcon, MoveModeIcon, RepairToolIcon,
  RotateModeIcon, ScaleModeIcon, SculptToolIcon, SelectToolIcon,
} from '../icons/ModelingIcons';

const hints = {
  select: [SelectToolIcon, 'Click to select · Shift-click to add or remove'],
  translate: [MoveModeIcon, 'Select an object, then drag an arrow to move it'],
  rotate: [RotateModeIcon, 'Select an object, then drag a ring to rotate it'],
  scale: [ScaleModeIcon, 'Select an object, then type a percentage or drag a handle'],
  add_shape: [AddShapeToolIcon, 'Choose a shape above to add it to the scene'],
  combine: [CombineToolIcon, 'Select two objects, then preview the result before applying'],
  sculpt: [SculptToolIcon, 'Left-drag to sculpt'],
  cut: [CutToolIcon, 'Drag the cutting plane into place, then click Apply'],
  repair: [RepairToolIcon, 'Select an object, then click Check Mesh to find issues'],
} as const;

export const TOOL_HINT_MS = 8000;
const NAVIGATION_HINT_MS = 12000;

function MouseIcon({ button }: { button: 'either' | 'right' | 'wheel' }) {
  return (
    <svg aria-hidden="true" width="17" height="19" viewBox="0 0 18 20" fill="none">
      <rect x="2.5" y="1" width="13" height="18" rx="6.5" stroke="currentColor" strokeWidth="1.4" />
      {button === 'wheel' ? (
        <path d="M9 4.5v4" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
      ) : (
        <g fill="currentColor">
          {button === 'either' && <path d="M8.2 2.6A5 5 0 0 0 4 7.5V9h4.2Z" />}
          <path d="M9.8 2.6A5 5 0 0 1 14 7.5V9H9.8Z" />
        </g>
      )}
    </svg>
  );
}

interface ViewportHintProps {
  tool: ModelingToolFamily;
  mode: TransformMode;
  hasFilmstrip: boolean;
  ready: boolean;
}

export function ViewportHint({ tool, mode, hasFilmstrip, ready }: ViewportHintProps) {
  const cue = tool === 'transform' ? mode : tool;
  // Show navigation on first entry only. Returning to neutral or closing a panel
  // should not replay an expired hint.
  const [lastCue, setLastCue] = useState<typeof cue | undefined>(undefined);
  const [visible, setVisible] = useState(false);
  if (!ready) return null;
  if (lastCue !== cue) {
    setVisible(lastCue === undefined || cue !== null);
    setLastCue(cue);
  }
  if (!visible) return null;
  const hint = cue && hints[cue];
  const Icon = hint?.[0];
  return (
    <div key={cue} role="status" className="viewport-hint"
      style={{ bottom: hasFilmstrip ? 116 : 20, animationDuration: `${tool ? TOOL_HINT_MS : NAVIGATION_HINT_MS}ms` }}
      onAnimationEnd={() => setVisible(false)}
    >
      {Icon && hint && <span><Icon size={17} />{hint[1]}</span>}
      {(!tool || tool === 'sculpt') && <>
        <span><MouseIcon button="wheel" />Hold the wheel and drag to orbit</span>
        <span><MouseIcon button={tool ? 'right' : 'either'} />{tool ? 'Right-drag' : 'Drag with either button'} to pan</span>
        {!tool && <span><MouseIcon button="wheel" />Scroll to zoom</span>}
      </>}
    </div>
  );
}
