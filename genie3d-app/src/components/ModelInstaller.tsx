import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ModelPreflightInfo } from '../types/model_manifest';

const API = 'http://127.0.0.1:8765';
type Installation = { state: 'idle' | 'downloading' | 'complete' | 'failed'; message: string };

export function ModelInstaller({ models, initialModelId, onClose, onInstalled }: {
  models: ModelPreflightInfo[];
  initialModelId: string;
  onClose: () => void;
  onInstalled: () => void;
}) {
  const [modelId, setModelId] = useState(initialModelId);
  const [job, setJob] = useState<Installation>({ state: 'idle', message: '' });
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const model = models.find(item => item.id === modelId);
  const unavailable = model?.adapter_available !== true;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => previous?.focus();
  }, []);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    setJob({ state: 'idle', message: '' });
    setError('');
    const poll = async () => {
      try {
        const response = await fetch(`${API}/models/${encodeURIComponent(modelId)}/installation`);
        if (!response.ok) throw new Error('Installation status is unavailable. The backend may need its normal update/restart.');
        const next: Installation = await response.json();
        if (disposed) return;
        setJob(next);
        setError('');
        if (next.state === 'complete') { onInstalled(); return; }
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : 'Cannot reach the model installer.');
      }
      if (!disposed) timer = setTimeout(poll, 2000);
    };
    if (modelId) void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [modelId, onInstalled]);

  const install = async () => {
    setStarting(true);
    setError('');
    try {
      const response = await fetch(`${API}/models/${encodeURIComponent(modelId)}/installation`, { method: 'POST' });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : 'Could not start model installation.');
      setJob(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Cannot reach the model installer.');
    } finally { setStarting(false); }
  };

  return createPortal(
    <div data-model-dialog style={{ position: 'fixed', inset: 0, zIndex: 21000, background: 'var(--popup-backdrop)', display: 'grid', placeItems: 'center', padding: 24 }}>
      <section className="popup-glass-surface" role="dialog" aria-modal="true" aria-labelledby="model-installer-title"
        onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
          if (event.key === 'Tab') {
            const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled)'));
            const first = controls[0], last = controls[controls.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
          }
        }}
        style={{ width: 'min(460px, 100%)', padding: 24, borderRadius: 18, color: 'var(--text-primary)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
          <h2 id="model-installer-title" style={{ margin: 0, fontSize: 18 }}>Model installation</h2>
          <button ref={closeRef} type="button" className="btn btn-ghost" onClick={onClose} aria-label="Close model installation">×</button>
        </div>
        <label style={{ display: 'grid', gap: 8, fontSize: 13 }}>Model
          <select value={modelId} disabled={starting || job.state === 'downloading'} onChange={event => setModelId(event.target.value)}
            style={{ padding: 8, color: 'var(--text-primary)', background: '#101725', borderRadius: 6 }}>
            {models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <p style={{ fontSize: 13, lineHeight: 1.5 }}>
          {unavailable ? 'Installation unavailable: this model is not supported by this version of Genie.' : model?.is_installed ? 'Required model files are installed.' : 'Download the model and required components to this app’s model storage.'}
        </p>
        {unavailable && <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{model?.runtime_reason || 'A compatible model runtime is required before installation.'}</p>}
        <div role="status" aria-live="polite" style={{ fontSize: 13, marginBottom: 12 }}>
          {job.state === 'downloading' && <progress aria-label="Model installation in progress" style={{ width: '100%' }} />}
          {job.message}
        </div>
        {error && <p role="alert" style={{ fontSize: 13, color: '#ff9b91' }}>{error}</p>}
        {!unavailable && !model?.is_installed && job.state !== 'complete' && <button type="button" className="btn" disabled={starting || job.state === 'downloading'} onClick={() => void install()}>
          {starting ? 'Starting…' : job.state === 'downloading' ? 'Downloading…' : job.state === 'failed' ? 'Retry download' : 'Download and install'}
        </button>}
        {job.state === 'downloading' && <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>You can close this window. The download continues while Genie is running.</p>}
      </section>
    </div>, document.body,
  );
}
