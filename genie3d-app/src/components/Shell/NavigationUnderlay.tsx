import React, { useContext } from 'react';
import { WorkspaceRevealContext } from './WorkspaceRevealContext';
import { ProjectHubContent } from './ProjectHubContent';

export interface NavigationUnderlayProps {
  /** If omitted, reads from WorkspaceRevealContext */
  isOpen?: boolean;
  children?: React.ReactNode;
  style?: React.CSSProperties;
  className?: string;
  onStartNew?: () => void;
  onSelectProject?: (name: string) => void;
}

/**
 * Structural underlay surface positioned physically behind the main workspace (z-index: 0).
 * Houses the ChatGPT-style project library drawer.
 */
export const NavigationUnderlay: React.FC<NavigationUnderlayProps> = ({
  isOpen: propIsOpen,
  children,
  style,
  className = '',
  onStartNew,
  onSelectProject,
}) => {
  const context = useContext(WorkspaceRevealContext);
  const isOpen = propIsOpen !== undefined ? propIsOpen : context.isOpen;

  return (
    <aside
      data-guide-anchor="project-hub-panel"
      className={`navigation-underlay ${className}`}
      style={{
        ...style,
      }}
      aria-hidden={!isOpen}
      tabIndex={isOpen ? 0 : -1}
    >
      {children ? children : <ProjectHubContent onStartNew={onStartNew} onSelectProject={onSelectProject} />}
    </aside>
  );
};
