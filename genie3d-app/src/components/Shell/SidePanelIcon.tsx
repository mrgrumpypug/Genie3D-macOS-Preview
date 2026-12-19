import React from 'react';

export interface SidePanelIconProps {
  /** Whether the underlay drawer is currently open */
  isOpen?: boolean;
  /** Width and height in pixels */
  size?: number;
  /** Stroke color override */
  color?: string;
  /** Style overrides */
  style?: React.CSSProperties;
  /** Class name */
  className?: string;
}

/**
 * Pixel-accurate vector representation of the user-provided
 * side-panel drawer toggle icons:
 * - Idle / closed state: Rounded rectangle with left divider and right-pointing chevron (reveals underlay)
 * - Open state: Left-pointing chevron (restores workspace)
 */
export const SidePanelIcon: React.FC<SidePanelIconProps> = ({
  isOpen = false,
  size = 14,
  color = 'currentColor',
  style,
  className,
}) => {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth="2.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={{
        display: 'block',
        transition: 'stroke 0.18s ease, transform 0.22s ease',
        ...style,
      }}
      aria-hidden="true"
    >
      {/* Outer rounded container */}
      <rect x="2.5" y="2.5" width="19" height="19" rx="4.2" />

      {/* Left panel divider line (at ~38% width) */}
      <line x1="9" y1="2.5" x2="9" y2="21.5" />

      {/* Directional chevron indicator */}
      {isOpen ? (
        // When open: chevron points left to indicate restoring foreground sheet
        <polyline points="16 8.5 12.5 12 16 15.5" />
      ) : (
        // When closed: chevron points right matching input_file_1.png (reveal underlay)
        <polyline points="13.5 8.5 17 12 13.5 15.5" />
      )}
    </svg>
  );
};
