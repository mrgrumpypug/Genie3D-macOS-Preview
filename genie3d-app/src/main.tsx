import { invoke, isTauri } from '@tauri-apps/api/core';
import { DesktopTooltipSurface } from './components/DesktopTooltip';
import { installAppLifecycle } from './appLifecycle';
import React, { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { getCurrentWindow } from '@tauri-apps/api/window'
import './styles/globals.css'
import { GlobalTooltips } from './components/GlobalTooltips'
import { ModelSubmenuSurface } from './components/ModelSubmenuSurface.tsx'

// Prevent native browser context menus across viewports, canvases, images, and UI.
// Preserves context menus only inside text inputs/textareas or explicit opt-in elements.
window.addEventListener('contextmenu', (e: MouseEvent) => {
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.isContentEditable ||
      target.closest('[data-allow-context-menu]'))
  ) {
    return;
  }
  e.preventDefault();
});

// Prevent internal UI elements, images, canvases, and links from ghost-dragging.
// Does NOT affect external file drops from the OS desktop/explorer into DropZone.
window.addEventListener('dragstart', (e: DragEvent) => {
  const target = e.target as HTMLElement | null;
  if (target && target.closest('[data-allow-drag="true"]')) {
    return;
  }
  e.preventDefault();
});

let windowLabel = 'main';
try {
  windowLabel = getCurrentWindow().label;
} catch {
  // outside Tauri
}

const isDesktopPopup =
  (windowLabel.startsWith('model-') && windowLabel.endsWith('-popup')) ||
  window.location.hash.startsWith('#desktop-popup');

if (isDesktopPopup) {
  document.documentElement.classList.add('desktop-popup');
  document.body.classList.add('desktop-popup');
  document.documentElement.style.setProperty('background', 'transparent', 'important');
  document.body.style.setProperty('background', 'transparent', 'important');
  const rootElem = document.getElementById('root')!;
  rootElem.style.setProperty('background', 'transparent', 'important');
  createRoot(rootElem).render(windowLabel === 'model-tooltip-popup'
    ? <DesktopTooltipSurface />
    : <ModelSubmenuSurface />);
} else {
  const macRemote = import.meta.env.VITE_GENIE_MAC_REMOTE === '1';
  const App = lazy(() => macRemote
    ? import('./features/phone/MacRemoteWorkspace')
    : import('./App.tsx'));
  if (!macRemote) installAppLifecycle();
  if (!macRemote && isTauri()) {
    void invoke('frontend_milestone', { milestone: 'react-loaded' }).then(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        void invoke('frontend_milestone', { milestone: 'first-paint' });
      }));
    });
  }
interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

class AppErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('App Uncaught Error:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div style={{
          width: '100vw',
          height: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#07070E',
          color: '#F8FAFC',
          fontFamily: 'Inter, system-ui, sans-serif',
          padding: 24,
          boxSizing: 'border-box',
        }}>
          <div style={{
            maxWidth: 520,
            padding: '28px 32px',
            background: 'rgba(15, 23, 42, 0.95)',
            border: '1px solid rgba(239, 68, 68, 0.3)',
            borderRadius: 14,
            boxShadow: '0 20px 50px rgba(0,0,0,0.8)',
            textAlign: 'center',
          }}>
            <h2 style={{ fontSize: 18, color: '#EF4444', margin: '0 0 12px 0' }}>Application Error</h2>
            <p style={{ fontSize: 13, color: '#94A3B8', margin: '0 0 20px 0', lineHeight: 1.5, wordBreak: 'break-word' }}>
              {this.state.error?.message || 'An unexpected error occurred while rendering the view.'}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                padding: '8px 20px',
                borderRadius: 8,
                background: '#2563EB',
                border: 'none',
                color: '#FFFFFF',
                fontWeight: 600,
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              Reload Genie 3D
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <GlobalTooltips />
      <Suspense fallback={null}><App /></Suspense>
    </AppErrorBoundary>
  </StrictMode>,
);
}
