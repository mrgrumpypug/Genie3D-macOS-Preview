import React from 'react';
import type { ToolIconProps } from './ToolIcons';
export { ClaySculptIcon as SculptToolIcon } from './ToolIcons';

const svgDefaults = (
  size: number,
  color: string,
  strokeWidth: number,
  className?: string,
  style?: React.CSSProperties
) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: color,
  strokeWidth,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  className,
  style: { display: 'block', flexShrink: 0, ...style },
  'aria-hidden': true as const,
});

/** Select cursor arrow */
export const SelectToolIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 1.85,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M5 3.5 18.5 11.5 12 13.5 9.5 20 5 3.5Z" />
  </svg>
);

/** Transform 3D gizmo axes */
export const TransformToolIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 1.85,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M12 3v18" />
    <path d="M3 12h18" />
    <path d="m9 6 3-3 3 3" />
    <path d="m9 18 3 3 3-3" />
    <path d="m6 9-3 3 3 3" />
    <path d="m18 9 3 3-3 3" />
  </svg>
);

/** Add Shape primitive cube with plus */
export const AddShapeToolIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 1.85,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M12 3 4.5 7.2v7.6L12 19l7.5-4.2V7.2L12 3Z" />
    <path d="M12 11.4 4.5 7.2" />
    <path d="M12 11.4 19.5 7.2" />
    <path d="M12 11.4V19" />
    <path d="M18 16.5v5" />
    <path d="M15.5 19h5" />
  </svg>
);

/** Combine / Boolean overlapping shapes */
export const CombineToolIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 1.85,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <circle cx="9.5" cy="9.5" r="5.5" />
    <circle cx="14.5" cy="14.5" r="5.5" />
  </svg>
);

/** Brush glyphs share the rail's 24-unit grid. Their buttons supply the labels. */
export const DrawBrushIcon = () => (
  <svg {...svgDefaults(17, 'currentColor', 1.9)}>
    <path d="m3 21 1.3-5.3L16.5 3.5a2.8 2.8 0 0 1 4 4L8.3 19.7 3 21Zm11-15 4 4" />
  </svg>
);

export const InflateBrushIcon = () => (
  <svg {...svgDefaults(17, 'currentColor', 1.9)}>
    <path d="M2 19h2a8 8 0 0 1 16 0h2M12 3v5m-3-2 3-3 3 3" />
  </svg>
);

export const GrabBrushIcon = () => (
  <svg {...svgDefaults(17, 'currentColor', 1.8)}>
    <path d="M7.5 13V6a1.7 1.7 0 0 1 3.4 0v5-7a1.7 1.7 0 0 1 3.4 0v7-5.5a1.7 1.7 0 0 1 3.4 0V12 8.5a1.7 1.7 0 0 1 3.4 0V14a7.5 7.5 0 0 1-7.5 7.5h-1c-3 0-5-1.6-6.5-4L3 12.8c-1.2-2 1-3.8 2.7-2Z" />
  </svg>
);

export const FlattenBrushIcon = () => (
  <svg {...svgDefaults(17, 'currentColor', 1.9)}>
    <path d="M12 3v10m-4-4 4 4 4-4M3 18h18" />
    <path d="M6 21h12" opacity=".55" />
  </svg>
);

/** Plane Cut / Slice through mesh */
export const CutToolIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 1.85,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M3 14V5a1 1 0 0 1 1-1h10L3 14ZM21 10v9a1 1 0 0 1-1 1H10l11-10Z" />
    <path d="M3 20 21 4" strokeDasharray="3 3" />
  </svg>
);

/** Repair / Mesh Check & Heal */
export const RepairToolIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 1.85,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.7-3.7a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 1 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9l-3.7 3.7Z" />
  </svg>
);

/** Secondary pill: New Empty Scene */
export const NewSceneIcon: React.FC<ToolIconProps> = ({
  size = 16,
  color = 'currentColor',
  strokeWidth = 1.8,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <rect x="4" y="4" width="16" height="16" rx="3" strokeDasharray="3 2.5" />
    <path d="M12 8.5v7" />
    <path d="M8.5 12h7" />
  </svg>
);

/** Secondary pill: Wireframe toggle */
export const WireframeIcon: React.FC<ToolIconProps> = ({
  size = 16,
  color = 'currentColor',
  strokeWidth = 1.8,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z" />
    <path d="M12 12 4 7.5" />
    <path d="M12 12l8-4.5" />
    <path d="M12 12v9" />
    <path d="M4 16.5 12 12l8 4.5" strokeOpacity="0.45" />
  </svg>
);

/** Secondary pill: Reset Camera View */
export const ResetViewIcon: React.FC<ToolIconProps> = ({
  size = 16,
  color = 'currentColor',
  strokeWidth = 1.8,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
    <path d="M3 3v5h5" />
    <circle cx="12" cy="12" r="2" />
  </svg>
);

/** Undo / Redo */
export const UndoIcon: React.FC<ToolIconProps> = ({
  size = 15,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M9 14 4 9l5-5" />
    <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
  </svg>
);

export const RedoIcon: React.FC<ToolIconProps> = ({
  size = 15,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="m15 14 5-5-5-5" />
    <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
  </svg>
);

/** Transform mode icons */
export const MoveModeIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20" />
  </svg>
);

export const RotateModeIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
    <path d="M21 3v5h-5" />
  </svg>
);

export const ScaleModeIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
  </svg>
);

/** Primitive Shape Icons */
export const SphereShapeIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 1.9,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <circle cx="12" cy="12" r="8.5" />
    <ellipse cx="12" cy="12" rx="8.5" ry="3.2" strokeOpacity="0.65" />
  </svg>
);

export const BoxShapeIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 1.9,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M12 3 4.5 7.3v9.4L12 21l7.5-4.3V7.3L12 3Z" />
    <path d="M12 12 4.5 7.3" />
    <path d="M12 12l7.5-4.3" />
    <path d="M12 12v9" />
  </svg>
);

export const CylinderShapeIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 1.9,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <ellipse cx="12" cy="6" rx="7" ry="2.8" />
    <path d="M5 6v12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8V6" />
  </svg>
);

export const CapsuleShapeIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 1.9,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <rect x="7" y="3" width="10" height="18" rx="5" />
    <path d="M7 9h10" strokeOpacity="0.5" />
    <path d="M7 15h10" strokeOpacity="0.5" />
  </svg>
);

export const ConeShapeIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 1.9,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M12 3 5 18c0 1.5 3.13 2.7 7 2.7s7-1.2 7-2.7L12 3Z" />
    <ellipse cx="12" cy="18" rx="7" ry="2.7" strokeOpacity="0.6" />
  </svg>
);

export const TorusShapeIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 1.9,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <ellipse cx="12" cy="12" rx="9" ry="5.5" />
    <ellipse cx="12" cy="12" rx="3.5" ry="1.8" />
  </svg>
);

export const TrashIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 1.9,
  className,
  style,
}) => (
  <svg {...svgDefaults(size, color, strokeWidth, className, style)}>
    <path d="M3 6h18" />
    <path d="M8 6V4h8v2" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
  </svg>
);
