import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { BrandMark } from './BrandMark';
import './setupWizard.css';

export type SetupPhase =
  | 'required'
  | 'starting'
  | 'runtime'
  | 'models'
  | 'checking'
  | 'fallback'
  | 'ready'
  | 'error';

export type SetupItemStatus =
  | 'queued'
  | 'downloading'
  | 'verifying'
  | 'verified'
  | 'fallback_needed'
  | 'error';

export interface SetupPackageItem {
  id: string;
  name?: string;
  label?: string;
  status: SetupItemStatus | string;
  downloaded?: number;
  total?: number;
  sha256?: string;
  error?: string;
  message?: string;
}

export interface SetupStatus {
  phase: SetupPhase;
  platform?: 'macos' | 'windows' | string;
  accelerator?: string;
  items?: SetupPackageItem[];
  overallDownloaded?: number;
  overallTotal?: number;
  paused?: boolean;
  dataDirectory: string;
  requiredBytes: number;
  activeError?: string;
  // Legacy minimal fields kept for backward compatibility
  message?: string;
  file?: string;
  downloaded?: number;
  total?: number;
  error?: string;
}

const API = 'http://127.0.0.1:8765';
const SETUP_HEADERS = { 'Content-Type': 'application/json', 'X-Genie-Setup': '1' };

const gib = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);

const ITEM_STATUS_LABELS: Record<string, string> = {
  queued: 'Queued',
  downloading: 'Downloading',
  verifying: 'Verifying SHA-256',
  verified: 'Verified',
  fallback_needed: 'Fallback Needed',
  error: 'Fallback Needed',
};

function formatItemBadge(status: string): string {
  return ITEM_STATUS_LABELS[status] ?? status;
}

function detectPlatformPill(status: SetupStatus): { title: string; detail: string } {
  const rawPlatform = (status.platform ?? '').toLowerCase();
  const isMac =
    rawPlatform === 'macos' ||
    rawPlatform === 'darwin' ||
    (!rawPlatform && typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent));

  if (isMac) {
    return {
      title: 'Apple Silicon',
      detail: status.accelerator || 'Metal / MPS',
    };
  }
  return {
    title: 'Windows x64',
    detail: status.accelerator || 'CUDA',
  };
}

function canUseTauri(): boolean {
  try {
    return isTauri();
  } catch {
    return false;
  }
}

export function SetupWizard() {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [seenNonReady, setSeenNonReady] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  const [dataDirInput, setDataDirInput] = useState('');
  const [dataDirEdited, setDataDirEdited] = useState(false);
  const [existingRoot, setExistingRoot] = useState('');
  const [includeConcepts, setIncludeConcepts] = useState(false);

  const [manualFallbackOpen, setManualFallbackOpen] = useState(false);
  const [selectedFallbackId, setSelectedFallbackId] = useState('');
  const [fallbackTab, setFallbackTab] = useState<'url' | 'local'>('url');
  const [fallbackUrl, setFallbackUrl] = useState('');
  const [fallbackToken, setFallbackToken] = useState('');
  const [fallbackPath, setFallbackPath] = useState('');
  const [fallbackLocalKind, setFallbackLocalKind] = useState<'file' | 'folder'>('file');

  const [requestError, setRequestError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  const automaticStart = useRef(false);

  const hasRichItems = Boolean(status?.items && status.items.length > 0);
  const showReadyStage = Boolean(status?.phase === 'ready' && seenNonReady && hasRichItems && !dismissed);
  const blocking = Boolean(status && (status.phase !== 'ready' || showReadyStage));

  useEffect(() => {
    if (!blocking) return;
    const previous = document.activeElement;
    dialogRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [blocking]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const response = await fetch(`${API}/setup/status`, { signal: controller.signal });
        if (response.status === 404) return; // Development builds have no setup wizard.
        if (response.ok) {
          const next: SetupStatus = await response.json();
          setStatus(next);
          if (next.phase !== 'ready') {
            setSeenNonReady(true);
            if (next.phase === 'fallback') setManualFallbackOpen(true);
          }
          if (next.phase === 'ready') return;
        }
      } catch {
        /* The supervised backend can still be starting. */
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 1000);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  const effectiveDataDir = dataDirEdited ? dataDirInput : (status?.dataDirectory ?? '');

  const postSetup = async (endpoint: string, payload?: Record<string, unknown>, fallbackError = 'Setup request failed.') => {
    setSubmitting(true);
    setRequestError('');
    try {
      const response = await fetch(`${API}${endpoint}`, {
        method: 'POST',
        headers: SETUP_HEADERS,
        body: payload ? JSON.stringify(payload) : undefined,
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error((result as { detail?: string }).detail || fallbackError);
      return true;
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setSubmitting(false);
    }
  };

  const start = async () => {
    const payload: Record<string, unknown> = {
      existingRoot: existingRoot.trim() || null,
      includeConcepts,
    };
    if (dataDirEdited && dataDirInput.trim() && dataDirInput.trim() !== status?.dataDirectory) {
      payload.dataDirectory = dataDirInput.trim();
    }
    setManualFallbackOpen(false);
    await postSetup('/setup/start', payload, 'Could not start setup.');
  };

  const togglePause = async () => {
    if (!status) return;
    const endpoint = status.paused ? '/setup/resume' : '/setup/pause';
    await postSetup(endpoint, {}, status.paused ? 'Could not resume download.' : 'Could not pause download.');
  };

  const submitFallback = async () => {
    const itemId = selectedFallbackId || status?.items?.find(i => i.status === 'fallback_needed' || i.status === 'error')?.id || '';
    const payload =
      fallbackTab === 'url'
        ? {
            ...(itemId ? { itemId } : {}),
            url: fallbackUrl.trim(),
            ...(fallbackToken.trim() ? { hfToken: fallbackToken.trim() } : {}),
          }
        : {
            ...(itemId ? { itemId } : {}),
            ...(fallbackLocalKind === 'folder'
              ? { localFolder: fallbackPath.trim() }
              : { localFile: fallbackPath.trim() }),
          };

    const ok = await postSetup('/setup/fallback', payload, 'Could not apply fallback source.');
    if (ok) setManualFallbackOpen(false);
  };

  const retryHuggingFace = async () => {
    setManualFallbackOpen(false);
    await start();
  };

  const pickStorageFolder = async () => {
    if (!canUseTauri()) return;
    try {
      const picked = await invoke<string | null>('pick_folder');
      if (picked) {
        setDataDirInput(picked);
        setDataDirEdited(true);
      }
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : String(error));
    }
  };

  const pickFallbackTarget = async (kind: 'file' | 'folder') => {
    if (!canUseTauri()) return;
    try {
      const command = kind === 'file' ? 'pick_setup_file' : 'pick_folder';
      const picked = await invoke<string | null>(command);
      if (picked) {
        setFallbackPath(picked);
        setFallbackLocalKind(kind);
      }
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : String(error));
    }
  };

  const startFirstRun = useEffectEvent(() => {
    void start();
  });

  useEffect(() => {
    if (import.meta.env.VITE_GENIE_AUTO_SETUP !== '1' || automaticStart.current || status?.phase !== 'required') return;
    automaticStart.current = true;
    startFirstRun();
  }, [status?.phase]);

  if (!status || (status.phase === 'ready' && !showReadyStage)) return null;

  const isStage3Fallback = status.phase === 'fallback' || manualFallbackOpen;
  const isStage4Ready = showReadyStage;
  const isStage1Welcome = !isStage3Fallback && !isStage4Ready && status.phase === 'required';
  const isStage2Progress = !isStage1Welcome && !isStage3Fallback && !isStage4Ready;

  const overallDownloaded = status.overallDownloaded ?? status.downloaded ?? 0;
  const overallTotal = status.overallTotal ?? status.total ?? 0;
  const percent = overallTotal > 0 ? Math.min(100, Math.round((overallDownloaded / overallTotal) * 100)) : 0;
  const activeError = requestError || status.activeError || status.error || '';
  const platformPill = detectPlatformPill(status);
  const items = status.items ?? [];
  const activeFallbackItem =
    items.find(item => item.id === selectedFallbackId) ||
    items.find(item => item.status === 'fallback_needed' || item.status === 'error');
  const stageNumber = isStage1Welcome ? 1 : isStage2Progress ? 2 : isStage3Fallback ? 3 : 4;
  const busy = submitting || (isStage1Welcome && status.phase !== 'required');

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="setup-layer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="setup-title"
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key !== 'Tab') return;
        const controls = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), summary, [role="tab"]',
          ),
        ).filter(element => element.offsetParent !== null);
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (!first) {
          event.preventDefault();
          return;
        }
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }}
    >
      <section className="setup-card" data-stage={stageNumber}>
        <header className="setup-brand-header">
          <div className="setup-brand-squircle">
            <BrandMark variant="master" size={48} />
          </div>
          <div className="setup-header-copy">
            <h1 id="setup-title">Set up Genie 3D</h1>
            <p className="setup-subtitle">
              {isStage1Welcome && 'Tiny online installer · downloads runtime & AI models on demand'}
              {isStage2Progress && 'Downloading and verifying packages from Hugging Face'}
              {isStage3Fallback && 'Recover stalled or blocked downloads with a mirror or local file'}
              {isStage4Ready && 'All packages verified and ready'}
            </p>
          </div>
          <span className="setup-stage-pill" aria-label={`Stage ${stageNumber} of 4`}>
            {stageNumber} / 4
          </span>
        </header>

        {isStage1Welcome && (
          <div className="setup-stage-body">
            <div className="setup-glass-panel setup-platform-row">
              <div>
                <span className="setup-label">Target Environment</span>
                <div className="setup-platform-pill">
                  <span className="setup-platform-dot" aria-hidden="true" />
                  <strong>{platformPill.title}</strong>
                  <span>{platformPill.detail}</span>
                </div>
              </div>
              <span className="setup-download-size">
                {gib(status.requiredBytes)} GiB models + ~2.8 GiB runtime
              </span>
            </div>

            <div className="setup-field">
              <label htmlFor="setup-data-dir">Storage directory</label>
              <div className="setup-input-row">
                <input
                  id="setup-data-dir"
                  type="text"
                  value={effectiveDataDir}
                  disabled={busy}
                  onChange={event => {
                    setDataDirInput(event.target.value);
                    setDataDirEdited(true);
                  }}
                />
                {canUseTauri() && (
                  <button
                    type="button"
                    className="liquid-glass-btn setup-browse-btn"
                    disabled={busy}
                    onClick={() => void pickStorageFolder()}
                  >
                    Browse
                  </button>
                )}
              </div>
            </div>

            <div className="setup-notice" role="note">
              <strong>Clean empty workspace guarantee:</strong> Only verified runtime and model weights are placed in this directory—zero bundled weights or leftover installer clutter.
            </div>

            <label className="setup-checkbox">
              <input
                type="checkbox"
                checked={includeConcepts}
                disabled={busy}
                onChange={event => setIncludeConcepts(event.target.checked)}
              />
              <span>
                Include <strong>FLUX.2 klein 4B</strong> (optional text-to-image model)
              </span>
            </label>

            <details className="setup-advanced">
              <summary>Advanced options</summary>
              <label className="setup-folder">
                Use an existing model folder
                <input
                  aria-label="Existing model folder"
                  value={existingRoot}
                  disabled={busy}
                  onChange={event => setExistingRoot(event.target.value)}
                />
              </label>
            </details>

            {activeError && (
              <p className="setup-error" role="alert">
                {activeError}
              </p>
            )}

            <div className="setup-actions">
              <button
                type="button"
                className="btn glass-action liquid-glass-btn-primary"
                disabled={busy}
                onClick={() => void start()}
              >
                {busy ? 'Starting…' : 'Download & Install'}
              </button>
              <small className="setup-hint">Interrupted downloads resume automatically.</small>
            </div>
          </div>
        )}

        {isStage2Progress && (
          <div className="setup-stage-body">
            <div className="setup-glass-panel setup-progress" role="status" aria-live="polite">
              <div className="setup-progress-head">
                <span className="setup-progress-message">{status.message || 'Preparing download…'}</span>
                {overallTotal > 0 && <span className="setup-progress-pct">{percent}%</span>}
              </div>
              <progress aria-label="Current download" value={overallDownloaded} max={overallTotal || 1} />
              <div className="setup-progress-meta">
                <span>
                  {overallTotal > 0
                    ? `${gib(overallDownloaded)} / ${gib(overallTotal)} GiB`
                    : 'Calculating package sizes…'}
                </span>
                {status.file && <small>{status.file}</small>}
              </div>
            </div>

            {items.length > 0 && (
              <ul className="setup-package-list" aria-label="Package installation status">
                {items.map(item => {
                  const needsFallback = item.status === 'fallback_needed' || item.status === 'error';
                  return (
                    <li key={item.id} className="setup-package-row">
                      <div className="setup-package-info">
                        <span className="setup-package-name">{item.name || item.label || item.id}</span>
                        {item.message && <small className="setup-package-sub">{item.message}</small>}
                      </div>
                      <div className="setup-package-right">
                        <span className={`setup-badge setup-badge--${item.status}`}>
                          {formatItemBadge(item.status)}
                        </span>
                        {needsFallback && (
                          <button
                            type="button"
                            className="liquid-glass-btn setup-inline-btn"
                            onClick={() => {
                              setSelectedFallbackId(item.id);
                              setManualFallbackOpen(true);
                            }}
                          >
                            Fallback
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {activeError && (
              <p className="setup-error" role="alert">
                {activeError}
              </p>
            )}

            <div className="setup-actions-row">
              {status.phase !== 'error' && (
                <button
                  type="button"
                  className="liquid-glass-btn"
                  disabled={submitting}
                  onClick={() => void togglePause()}
                >
                  {status.paused ? 'Resume' : 'Pause'}
                </button>
              )}
              {(status.phase === 'error' || Boolean(activeFallbackItem)) && (
                <button
                  type="button"
                  className="liquid-glass-btn"
                  onClick={() => {
                    if (activeFallbackItem) setSelectedFallbackId(activeFallbackItem.id);
                    setManualFallbackOpen(true);
                  }}
                >
                  Provide Link / Local File
                </button>
              )}
              {status.phase === 'error' && (
                <button
                  type="button"
                  className="btn glass-action liquid-glass-btn-primary"
                  disabled={submitting}
                  onClick={() => void retryHuggingFace()}
                >
                  Retry Hugging Face
                </button>
              )}
            </div>
          </div>
        )}

        {isStage3Fallback && (
          <div className="setup-stage-body">
            {activeFallbackItem && (
              <div className="setup-glass-panel setup-fallback-target">
                <span className="setup-label">Package requiring recovery</span>
                <strong>{activeFallbackItem.name || activeFallbackItem.label || activeFallbackItem.id}</strong>
                {activeFallbackItem.error && <small className="setup-error-inline">{activeFallbackItem.error}</small>}
              </div>
            )}

            <div className="setup-segmented-tabs" role="tablist" aria-label="Fallback source">
              <button
                type="button"
                role="tab"
                aria-selected={fallbackTab === 'url'}
                className={`setup-tab ${fallbackTab === 'url' ? 'is-active' : ''}`}
                onClick={() => setFallbackTab('url')}
              >
                Provide Link (URL)
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={fallbackTab === 'local'}
                className={`setup-tab ${fallbackTab === 'local' ? 'is-active' : ''}`}
                onClick={() => setFallbackTab('local')}
              >
                Provide Local File / Folder
              </button>
            </div>

            {fallbackTab === 'url' ? (
              <div className="setup-fallback-pane" role="tabpanel">
                <div className="setup-field">
                  <label htmlFor="setup-fallback-url">Direct mirror or Hugging Face URL</label>
                  <input
                    id="setup-fallback-url"
                    type="url"
                    placeholder="https://huggingface.co/..."
                    value={fallbackUrl}
                    disabled={submitting}
                    onChange={event => setFallbackUrl(event.target.value)}
                  />
                </div>
                <div className="setup-field">
                  <label htmlFor="setup-fallback-token">Hugging Face token (optional)</label>
                  <input
                    id="setup-fallback-token"
                    type="password"
                    placeholder="hf_..."
                    value={fallbackToken}
                    disabled={submitting}
                    onChange={event => setFallbackToken(event.target.value)}
                  />
                </div>
              </div>
            ) : (
              <div className="setup-fallback-pane" role="tabpanel">
                <div className="setup-field">
                  <label htmlFor="setup-fallback-path">Local file or folder path</label>
                  <input
                    id="setup-fallback-path"
                    type="text"
                    aria-label="Local file or folder path"
                    placeholder="Select or paste path to downloaded weights"
                    value={fallbackPath}
                    disabled={submitting}
                    onChange={event => setFallbackPath(event.target.value)}
                  />
                </div>
                {canUseTauri() && (
                  <div className="setup-picker-row">
                    <button
                      type="button"
                      className="liquid-glass-btn"
                      disabled={submitting}
                      onClick={() => void pickFallbackTarget('file')}
                    >
                      Choose File…
                    </button>
                    <button
                      type="button"
                      className="liquid-glass-btn"
                      disabled={submitting}
                      onClick={() => void pickFallbackTarget('folder')}
                    >
                      Choose Folder…
                    </button>
                  </div>
                )}
              </div>
            )}

            {activeError && (
              <p className="setup-error" role="alert">
                {activeError}
              </p>
            )}

            <div className="setup-actions-row">
              <button
                type="button"
                className="btn glass-action liquid-glass-btn-primary"
                disabled={
                  submitting ||
                  (fallbackTab === 'url' ? !fallbackUrl.trim() : !fallbackPath.trim())
                }
                onClick={() => void submitFallback()}
              >
                {submitting ? 'Applying…' : 'Verify & Install'}
              </button>
              <button
                type="button"
                className="liquid-glass-btn"
                disabled={submitting}
                onClick={() => void retryHuggingFace()}
              >
                Retry Hugging Face
              </button>
            </div>
          </div>
        )}

        {isStage4Ready && (
          <div className="setup-stage-body">
            <ul className="setup-package-list" aria-label="Verified packages">
              {items.map(item => (
                <li key={item.id} className="setup-package-row">
                  <span className="setup-package-name">{item.name || item.label || item.id}</span>
                  <span className="setup-badge setup-badge--verified">✓ Verified</span>
                </li>
              ))}
            </ul>

            <div className="setup-actions-row">
              <button
                type="button"
                className="btn glass-action liquid-glass-btn-primary"
                onClick={() => setDismissed(true)}
              >
                Launch Genie 3D
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
