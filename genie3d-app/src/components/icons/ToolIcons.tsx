import React from 'react';

/** Diagonal arrows point inward to exit an expanded view, outward to expand. */
export const ExpandViewIcon = ({ size = 18, expanded = false }: { size?: number; expanded?: boolean }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={expanded ? "M21 3l-7 7m0-6v6h6M3 21l7-7m-6 0h6v6" : "M15 3h6v6M21 3l-7 7M9 21H3v-6M3 21l7-7"} />
  </svg>
);

export interface ToolIconProps {
  size?: number;
  color?: string;
  strokeWidth?: number;
  className?: string;
  style?: React.CSSProperties;
}

/** A sculpting stylus pulling a ridge out of the surface. */
export const ClaySculptIcon = ({size = 18, color = 'currentColor', strokeWidth = 1.85, className, style}: ToolIconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth}
    strokeLinecap="round" strokeLinejoin="round" className={className} style={{display:'block', ...style}} aria-hidden="true">
    <path d="m9 14 1.4-4.1 7-7a2 2 0 0 1 2.8 2.8l-7 7L9 14Z" />
    <path d="M2.5 20c3 0 3-3 6.5-3 4 0 4 3 8 3h4.5" />
  </svg>
);

/** Two even surface contours, with a glint above the polished edge. */
export const SmoothIcon = ({size = 18, color = 'currentColor', strokeWidth = 1.85, className, style}: ToolIconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth}
    strokeLinecap="round" strokeLinejoin="round" className={className} style={{display:'block', ...style}} aria-hidden="true">
    <path d="M2.5 12q4.75-3 9.5 0t9.5 0M2.5 18q4.75-3 9.5 0t9.5 0" />
    <path d="M17 2.5v6M14 5.5h6" />
  </svg>
);

/**
 * Precision Drafting Eraser (Mesh Erase / Mask Erase).
 * Professional beveled block eraser standard across digital design and 3D suites.
 */
export const EraserIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    style={{ display: 'block', ...style }}
    aria-hidden="true"
  >
    <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
    <path d="M22 21H7" />
    <path d="m5 11 9 9" />
  </svg>
);

/**
 * Marquee Box Selection (Box Select).
 * Classic dashed selection bounding box standard in Blender, Photoshop, and CAD tools.
 */
export const BoxSelectIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    style={{ display: 'block', ...style }}
    aria-hidden="true"
  >
    <rect x="3.5" y="3.5" width="17" height="17" rx="2.5" strokeDasharray="3.5 2.5" />
  </svg>
);

/**
 * Brush / Circle Selection.
 * Dashed selection circle with central cursor point, standard in Blender Circle Select and 3D brushes.
 */
export const BrushSelectIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    style={{ display: 'block', ...style }}
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="8" strokeDasharray="3 2" />
    <circle cx="12" cy="12" r="1.5" fill="currentColor" />
  </svg>
);

/**
 * Freehand Lasso Selection.
 * Freeform rope loop with crossover and knot, standard in Photoshop, Illustrator, and Blender.
 */
export const LassoIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    style={{ display: 'block', ...style }}
    aria-hidden="true"
  >
    <path d="M7 22a5 5 0 0 1-2-4" />
    <path d="M3.3 14A6.8 6.8 0 0 1 2 10c0-4.4 4.5-8 10-8s10 3.6 10 8-4.5 8-10 8a12 12 0 0 1-5-1" />
    <path d="M5 18a2 2 0 1 0 0-4 2 2 0 0 0 0 4z" />
    <path d="M10 22v-2" />
  </svg>
);

/**
 * Smart / AI Selection Brush (Magic Wand).
 * Standard across modern creative software (Photoshop Quick Select / Object Select, Canva AI, Procreate).
 */
export const SmartBrushIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    style={{ display: 'block', ...style }}
    aria-hidden="true"
  >
    <path d="M15 4V2" />
    <path d="M15 16v-2" />
    <path d="M8 9h2" />
    <path d="M20 9h2" />
    <path d="M17.8 11.8 19 13" />
    <path d="M15 9h.01" />
    <path d="M17.8 6.2 19 5" />
    <path d="m3 21 9-9" />
    <path d="M12.2 6.2 11 5" />
  </svg>
);

/**
 * Fine-tipped Paintbrush (Add Brush / Manual Brush).
 * Elegant angled brush with ferrule and bristles, standard across digital painting software.
 */
export const BrushAddIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    style={{ display: 'block', ...style }}
    aria-hidden="true"
  >
    <path d="m14 17-9-2.5" />
    <path d="M18.4 2.6a1 1 0 0 1 3 3L17.4 9.6a.5.5 0 0 0 0 .7l.9.9a2.4 2.4 0 0 1 0 3.4l-.9.9a.5.5 0 0 1-.7 0L8.4 7.3a.5.5 0 0 1 0-.7l.9-.9a2.4 2.4 0 0 1 3.4 0l.9.9a.5.5 0 0 0 .7 0l4.1-4z" />
    <path d="M9 8c-2 3-4 3-7 8" />
  </svg>
);

/**
 * Sparkles (Auto Select / AI).
 * 4-point magic sparkle stars for AI generation and automatic subject isolation.
 */
export const SparklesIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    style={{ display: 'block', ...style }}
    aria-hidden="true"
  >
    <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3Z" />
    <path d="M5 3v4" />
    <path d="M19 17v4" />
    <path d="M3 5h4" />
    <path d="M17 19h4" />
  </svg>
);

/**
 * Plus Mode Icon (+).
 */
export const PlusIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 2.5,
  className,
  style,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    style={{ display: 'block', ...style }}
    aria-hidden="true"
  >
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

/**
 * Minus Mode Icon (−).
 */
export const MinusIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 2.5,
  className,
  style,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    style={{ display: 'block', ...style }}
    aria-hidden="true"
  >
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

/**
 * Dismiss / Deselect / Cancel Icon (✕).
 */
export const XIcon: React.FC<ToolIconProps> = ({
  size = 14,
  color = 'currentColor',
  strokeWidth = 2,
  className,
  style,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    style={{ display: 'block', ...style }}
    aria-hidden="true"
  >
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

export const FolderIcon: React.FC<ToolIconProps> = ({
  size = 20,
  color = 'currentColor',
  strokeWidth = 1.6,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
  </svg>
);

export const FolderOpenIcon: React.FC<ToolIconProps> = ({
  size = 20,
  color = 'currentColor',
  strokeWidth = 1.6,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <path d="M3 18V7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1" />
    <path d="M3 18l2.2-6.6A2 2 0 0 1 7.1 10h12.6a1.5 1.5 0 0 1 1.4 2l-1.9 6a2 2 0 0 1-1.9 1.4H5a2 2 0 0 1-2-1.4Z" />
  </svg>
);

export const SelectImagesIcon: React.FC<ToolIconProps> = ({
  size = 20,
  color = 'currentColor',
  strokeWidth = 1.6,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <rect x="3" y="4" width="15" height="15" rx="2" />
    <circle cx="7.5" cy="8.5" r="1.2" />
    <path d="m18 15-3.5-3.5L7 19" />
    <path d="M19 3v5M16.5 5.5h5" />
  </svg>
);

export const BatchGridIcon: React.FC<ToolIconProps> = ({
  size = 20,
  color = 'currentColor',
  strokeWidth = 1.6,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <rect x="3" y="3" width="7.5" height="7.5" rx="1.5" />
    <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5" />
    <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5" />
    <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5" />
  </svg>
);

export const AutoBatchIcon: React.FC<ToolIconProps> = ({
  size = 20,
  color = 'currentColor',
  strokeWidth = 1.6,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <rect x="4" y="7" width="12" height="13" rx="2" />
    <path d="M8 7V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-2" />
    <path d="M10 11v4M8 13h4" />
  </svg>
);

export const SheetIntakeIcon: React.FC<ToolIconProps> = ({
  size = 20,
  color = 'currentColor',
  strokeWidth = 1.6,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 9.5h18M9.5 9.5V20M15 9.5V20" />
  </svg>
);

export const ProjectOpenIcon: React.FC<ToolIconProps> = ({
  size = 16,
  color = 'currentColor',
  strokeWidth = 1.6,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <path d="M14 4h6v6M20 4 10 14" />
    <path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" />
  </svg>
);

export const TransportPlayIcon: React.FC<ToolIconProps> = ({
  size = 16,
  color = 'currentColor',
  strokeWidth = 1.6,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <path d="M7 5.5 18 12 7 18.5Z" />
  </svg>
);

export const TransportPauseIcon: React.FC<ToolIconProps> = ({
  size = 16,
  color = 'currentColor',
  strokeWidth = 1.6,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <rect x="6.5" y="5" width="3.5" height="14" rx="1" />
    <rect x="14" y="5" width="3.5" height="14" rx="1" />
  </svg>
);

export const TransportStopIcon: React.FC<ToolIconProps> = ({
  size = 16,
  color = 'currentColor',
  strokeWidth = 1.6,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <rect x="6" y="6" width="12" height="12" rx="2" />
  </svg>
);

export const ReviewFilmstripIcon: React.FC<ToolIconProps> = ({
  size = 20,
  color = 'currentColor',
  strokeWidth = 1.6,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="M7.5 5v14M16.5 5v14M3 9.5h4.5M3 14.5h4.5M16.5 9.5H21M16.5 14.5H21" />
  </svg>
);

export const ModesIcon: React.FC<ToolIconProps> = ({
  size = 18,
  color = 'currentColor',
  strokeWidth = 1.75,
  className,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} style={{ display: 'block', ...style }} aria-hidden="true">
    <rect x="3.5" y="3.5" width="7" height="7" rx="1.75" />
    <rect x="3.5" y="13.5" width="7" height="7" rx="1.75" />
    <rect x="13.5" y="13.5" width="7" height="7" rx="1.75" />
    <rect x="14.2" y="4.2" width="5.6" height="5.6" rx="1.2" transform="rotate(45 17 7)" />
  </svg>
);
