import { useLayoutEffect, useRef } from 'react';
import { companionWorkspace } from './workspaceDesktop';
import type { WorkspaceOwner } from './workspaceDesktop';
export function useCompanionWorkspace(owner: WorkspaceOwner | null) {
  const key = useRef(Symbol('desktop-stage'));
  useLayoutEffect(() => { if (owner) companionWorkspace.publish(owner, key.current); else companionWorkspace.clear(key.current); });
  useLayoutEffect(() => () => companionWorkspace.clear(key.current), []);
}
