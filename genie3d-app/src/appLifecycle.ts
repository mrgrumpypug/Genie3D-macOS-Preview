import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

let shuttingDown = false;
const requests = new AbortController();
export const isShuttingDown = () => shuttingDown;

export function beginShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  requests.abort();
  window.dispatchEvent(new Event('genie3d:shutting-down'));
}

// Install once before React mounts. Also cancel in-flight API work and reject
// new requests from controls that have not yet unmounted during native cleanup.
export function installAppLifecycle() {
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== 'http://127.0.0.1:8765') return originalFetch(input, init);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return originalFetch(input, {
      ...init,
      signal: signal ? AbortSignal.any([signal, requests.signal]) : requests.signal,
    });
  };
  if (isTauri()) {
    void listen('app-shutting-down', beginShutdown);
    void invoke<{ phase: string }>('backend_status').then(status => {
      if (status.phase === 'shutting_down') beginShutdown();
    });
  }
}
