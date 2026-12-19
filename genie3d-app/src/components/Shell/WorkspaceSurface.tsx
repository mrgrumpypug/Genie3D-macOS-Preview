import React, { useContext, useCallback } from 'react';
import { WorkspaceRevealContext } from './WorkspaceRevealContext';

export interface WorkspaceSurfaceProps {
  /** If omitted, reads from WorkspaceRevealContext */
  isOpen?: boolean;
  children: React.ReactNode;
  style?: React.CSSProperties;
  className?: string;
}

/**
 * Foreground application surface (z-index: 1).
 * Behaves as a single physical sheet above the NavigationUnderlay.
 * Reflows and compresses horizontally via CSS bounds (left/right insets),
 * strictly avoiding transform: scaleX() distortion.
 */
export const WorkspaceSurface: React.FC<WorkspaceSurfaceProps> = ({
  isOpen: propIsOpen,
  children,
  style,
  className = '',
}) => {
  const context = useContext(WorkspaceRevealContext);
  const isOpen = propIsOpen !== undefined ? propIsOpen : context.isOpen;

  // Inform Three.js viewport and canvas resize observers when layout transition concludes
  const handleTransitionEnd = useCallback((e: React.TransitionEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget && (e.propertyName === 'left' || e.propertyName === 'right')) {
      window.dispatchEvent(new Event('resize'));
    }
  }, []);

  return (
    <div
      className={`workspace-surface ${className}`}
      data-open={isOpen}
      onTransitionEnd={handleTransitionEnd}
      style={{
        ...style,
      }}
    >
      {children}
    </div>
  );
};
