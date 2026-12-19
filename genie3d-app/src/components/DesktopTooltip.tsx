import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export function DesktopTooltipSurface() {
  const [text, setText] = useState('');
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void listen<{ view_mode?: string }>('desktop-submenu:update', ({ payload }) => {
      if (!disposed) setText(payload.view_mode ?? '');
    }).then(async unlisten => {
      if (disposed) { unlisten(); return; }
      stop = unlisten;
      const initial = await invoke<string | null>('desktop_tooltip_text');
      if (!disposed) setText(initial ?? '');
    });
    return () => { disposed = true; stop?.(); };
  }, []);
  return text ? (
    <div
      role="tooltip"
      style={{
        boxSizing: 'border-box',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        width: '100%',
        height: '100%',
        margin: 0,
        padding: '3px 8px',
        font: '11px/15px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        color: '#e2e8f0',
        background: '#0e1420',
        border: '1px solid #334155',
        borderRadius: 5,
        whiteSpace: text.length > 40 ? 'normal' : 'nowrap',
        overflowWrap: 'break-word',
        boxShadow: '0 4px 14px rgba(0,0,0,0.6)',
      }}
    >
      {text}
    </div>
  ) : null;
}
