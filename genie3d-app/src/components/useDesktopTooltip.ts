import { useEffect, useRef } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isShuttingDown } from '../appLifecycle';

let measureCtx: CanvasRenderingContext2D | null = null;

function measureTooltipDimensions(text: string): { width: number; height: number } {
  if (!measureCtx && typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    measureCtx = canvas.getContext('2d');
  }
  if (measureCtx) {
    measureCtx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    const metrics = measureCtx.measureText(text);
    const textWidth = Math.ceil(metrics.width);
    const maxTextWidth = 220;

    if (textWidth <= maxTextWidth) {
      // Single line: text width + 18px horizontal padding + 2px buffer
      const width = Math.max(36, textWidth + 20);
      const height = 26;
      return { width, height };
    } else {
      // Multi line: calculate lines
      const words = text.split(' ');
      let lineCount = 1;
      let curLineW = 0;
      for (const w of words) {
        const wWidth = measureCtx.measureText(w + ' ').width;
        if (curLineW + wWidth > maxTextWidth) {
          lineCount++;
          curLineW = wWidth;
        } else {
          curLineW += wWidth;
        }
      }
      const width = maxTextWidth + 20;
      const height = Math.min(80, Math.max(26, lineCount * 16 + 10));
      return { width, height };
    }
  }
  const estWidth = Math.min(220, Math.max(36, text.length * 7 + 20));
  return { width: estWidth, height: 26 };
}

export function useDesktopTooltip() {
  const anchor = useRef<{ element: HTMLElement; text: string } | null>(null);
  const queue = useRef(Promise.resolve());
  const send = (command: string, args: Record<string, unknown>) => {
    queue.current = queue.current.then(() => invoke<void>(command, args)).catch(() => {});
  };
  const hide = () => {
    anchor.current = null;
    if (isTauri()) send('hide_desktop_submenu', { menuType: 'tooltip' });
  };
  const position = () => {
    const current = anchor.current;
    if (!current || !current.element.isConnected || isShuttingDown()) return;
    const rect = current.element.getBoundingClientRect();
    const { width, height } = measureTooltipDimensions(current.text);
    send('show_desktop_submenu', {
      menuType: 'tooltip',
      viewMode: current.text,
      callerWindow: 'main',
      anchor: rect.toJSON(),
      contentWidth: width,
      contentHeight: height,
    });
  };
  useEffect(() => {
    if (!isTauri()) return;
    const moved = getCurrentWindow().onMoved(position);
    const resized = getCurrentWindow().onResized(hide);
    window.addEventListener('blur', hide);
    window.addEventListener('genie3d:shutting-down', hide);
    return () => {
      hide();
      void moved.then(stop => stop());
      void resized.then(stop => stop());
      window.removeEventListener('blur', hide);
      window.removeEventListener('genie3d:shutting-down', hide);
    };
  }, []);
  return {
    show: (element: HTMLElement, text: string) => {
      if (!isTauri() || isShuttingDown()) return;
      anchor.current = { element, text };
      position();
    },
    hide,
  };
}

