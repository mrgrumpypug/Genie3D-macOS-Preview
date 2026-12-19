import React from 'react';
import { useExpandedViewStore } from '../../store/useExpandedView';
import { motion, AnimatePresence } from 'framer-motion';
import { ProjectHubContent } from './ProjectHubContent';

export interface NavigationHoverPreviewProps {
  /** Whether the on-hover sneak peek overlay popup is visible */
  isOpen: boolean;
  children?: React.ReactNode;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  onClick?: () => void;
  onStartNew?: () => void;
  onSelectProject?: (name: string) => void;
}

/**
 * On-hover sneak peek overlay popup for the left side panel.
 * Appears as a long translucent popup with rounded corners over the workspace
 * when the user hovers over the left panel toggle button in the titlebar.
 */
export const NavigationHoverPreview: React.FC<NavigationHoverPreviewProps> = ({
  isOpen,
  children,
  onMouseEnter,
  onMouseLeave,
  onClick,
  onStartNew,
  onSelectProject,
}) => {
  const expanded = useExpandedViewStore(state => state.activeCount > 0);
  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          className="navigation-hover-preview"
          style={{ visibility: expanded ? 'hidden' : undefined, pointerEvents: expanded ? 'none' : undefined }}
          aria-hidden={expanded}
          initial={{ opacity: 0, x: -14, scale: 0.98 }}
          animate={{ opacity: 1, x: 0, scale: 1 }}
          exit={{ opacity: 0, x: -10, scale: 0.98 }}
          transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          onMouseEnter={onMouseEnter}
          onMouseLeave={onMouseLeave}
          onClick={onClick}
          role="region"
          aria-label="Project Hub sneak peek preview"
        >
          {children ? children : (
            <ProjectHubContent
              isPreview
              onStartNew={onStartNew}
              onSelectProject={onSelectProject}
            />
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
};
