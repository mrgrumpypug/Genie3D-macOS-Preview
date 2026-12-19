import React from 'react';

export interface WorkspaceRevealContextType {
  isOpen: boolean;
  setOpen?: (open: boolean) => void;
  toggle?: () => void;
}

export const WorkspaceRevealContext = React.createContext<WorkspaceRevealContextType>({
  isOpen: false,
});
