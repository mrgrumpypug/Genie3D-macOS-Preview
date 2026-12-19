import type { SurfaceDocument, SurfaceOptions, SurfaceReport } from './types';
const API = 'http://127.0.0.1:8765';

export async function surfaceRequest(path: string, body: FormData, signal?: AbortSignal) {
  const response = await fetch(`${API}/surfaces/${path}`, { method: 'POST', body, signal });
  if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.detail || 'Surface operation failed'); }
  return response;
}

export async function inspectSurface(blob: Blob, signal?: AbortSignal, session?: string): Promise<SurfaceDocument | null> {
  const body = new FormData(); body.append('mesh', blob, 'model.glb');
  if (session) body.append('session', session);
  return (await (await surfaceRequest('inspect', body, signal)).json()).document;
}

export async function rebuildSurface(blob: Blob, settings: SurfaceOptions, signal: AbortSignal,
  onMessage: (message: string) => void): Promise<{ blob: Blob; report: SurfaceReport }> {
  const body = new FormData(); body.append('mesh', blob, 'model.glb'); body.append('settings', JSON.stringify(settings));
  const { job_id: job } = await (await surfaceRequest('reconstruct', body, signal)).json();
  if (signal.aborted) { void fetch(`${API}/jobs/${job}/cancel`, { method: 'POST' }); throw new DOMException('Cancelled', 'AbortError'); }
  return new Promise((resolve, reject) => {
    const events = new EventSource(`${API}/status/${job}`); let done = false;
    const close = () => { events.close(); signal.removeEventListener('abort', cancel); };
    const cancel = () => {
      if (done) return; done = true; close();
      void fetch(`${API}/jobs/${job}/cancel`, { method: 'POST' }); reject(new DOMException('Cancelled', 'AbortError'));
    };
    signal.addEventListener('abort', cancel, { once: true });
    events.onmessage = async event => {
      if (done) return;
      try {
        const data = JSON.parse(event.data);
        if (data.log) onMessage(String(data.log));
        if (!data.done) return;
        done = true; close();
        if (data.error) throw new Error(data.error);
        if (!data.surface_report?.accepted) throw new Error(data.surface_report?.reason || 'The rebuilt surface did not pass geometry checks. Original retained.');
        const response = await fetch(`${API}/download/${job}`, { signal });
        if (!response.ok) throw new Error('Surface result could not be read');
        resolve({ blob: await response.blob(), report: data.surface_report });
      } catch (error) { done = true; close(); reject(error); }
    };
    events.onerror = cancel;
  });
}
