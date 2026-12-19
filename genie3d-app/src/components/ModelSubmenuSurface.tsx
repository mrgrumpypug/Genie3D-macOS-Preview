import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { menuKeys, menuPanels, menuPanelStyle } from './ModelMenuPanels';
import type { MenuAction, MenuPayload } from './modelMenuProtocol';

// This root has no application, preflight, installer, persistence, or backend
// effects. Every visible value is a versioned snapshot supplied by its owner.
export function ModelSubmenuSurface() {
  const [payload, setPayload] = useState<MenuPayload | null>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const label = getCurrentWindow().label;
    let revision = -1;
    const accept = (next: MenuPayload) => {
      if (disposed || label !== `model-menu-${next.session}-${next.panel}-popup`
        || !Number.isSafeInteger(next.revision) || next.revision <= revision) return;
      revision = next.revision;
      setPayload(next);
    };
    void (async () => {
      unlisten = await listen<MenuPayload>('model-menu:snapshot', event => accept(event.payload));
      if (disposed) { unlisten(); return; }
      const initial = await invoke<MenuPayload>('model_menu_ready');
      accept(initial);
    })().catch(error => console.error('Model menu renderer readiness:', error));
    return () => { disposed = true; unlisten?.(); };
  }, []);
  useEffect(() => {
    if (!payload) return;
    const first = requestAnimationFrame(() => {
      const second = requestAnimationFrame(() => {
        if (payload.focus) root.current?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')?.focus();
        void invoke('model_menu_painted', { session: payload.session, revision: payload.revision }).catch(console.error);
      });
      cleanup = () => cancelAnimationFrame(second);
    });
    let cleanup = () => {};
    return () => { cancelAnimationFrame(first); cleanup(); };
  }, [payload]);
  if (!payload) return null;
  const send = (action: MenuAction) => void invoke('model_menu_action', {
    session: payload.session, actionId: crypto.randomUUID(), action,
  }).catch(error => console.error('Model menu action:', error));
  const Panel = menuPanels[payload.panel];
  return <div data-desktop-popup><div ref={root} role="menu" aria-label={payload.panel === 'model' ? 'Model' : payload.panel === 'view' ? 'View' : 'Instructions'}
    data-model-submenu={payload.panel} className="popup-glass-surface omnibox-popup"
    onMouseEnter={() => send({ type: 'enter', panel: payload.panel })}
    onMouseLeave={() => send({ type: 'leave', panel: payload.panel })}
    onKeyDown={event => menuKeys(event, () => send({ type: 'back', panel: payload.panel, keyboard: true }))}
    style={{ ...menuPanelStyle, width: '100vw', height: '100dvh', maxHeight: '100dvh', overflowY: 'auto' }}>
    <Panel snapshot={payload.snapshot} onAction={send} />
  </div></div>;
}
