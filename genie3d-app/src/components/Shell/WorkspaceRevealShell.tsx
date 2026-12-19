import React, { useMemo } from 'react';
import './WorkspaceShell.css';
import { WorkspaceRevealContext } from './WorkspaceRevealContext';

export interface WorkspaceRevealShellProps {
  /** Authoritative open/closed state of the underlay reveal */
  open: boolean;
  /** Optional state update callback */
  onOpenChange?: (open: boolean) => void;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * WorkspaceRevealShell establishes the clipping boundary between the static TitleBar
 * and static StatusBar. Contains the underneath NavigationUnderlay (z: 0) and the
 * foreground WorkspaceSurface (z: 1).
 */
export const WorkspaceRevealShell: React.FC<WorkspaceRevealShellProps> = ({
  open,
  onOpenChange,
  children,
  className = '',
  style,
}) => {
  const contextValue = useMemo(() => ({
    isOpen: open,
    setOpen: onOpenChange,
    toggle: () => onOpenChange?.(!open),
  }), [open, onOpenChange]);

  return (
    <WorkspaceRevealContext.Provider value={contextValue}>
      <div
        className={`workspace-reveal-shell ${open ? 'drawer-open' : ''} ${className}`}
        style={style}
      >
        {children}
      </div>
    </WorkspaceRevealContext.Provider>
  );
};
