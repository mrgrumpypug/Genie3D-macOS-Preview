import { useLayoutEffect, useState, type CSSProperties } from 'react';

/** Body portals follow the visible workspace rather than the whole app window. */
export function useBatchPopupBounds() {
  const [bounds, setBounds] = useState<CSSProperties>();
  useLayoutEffect(() => {
    window.dispatchEvent(new Event('genie:batch-popup-open'));
    const workspace = document.querySelector('.workspace-surface');
    if (!workspace) return;
    const measure = () => {
      const rect = workspace.getBoundingClientRect();
      setBounds({ left: rect.left, top: rect.top, width: rect.width, height: rect.height, right: 'auto', bottom: 'auto' });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(workspace);
    window.addEventListener('resize', measure);
    workspace.addEventListener('transitionend', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      workspace.removeEventListener('transitionend', measure);
    };
  }, []);
  return bounds;
}
