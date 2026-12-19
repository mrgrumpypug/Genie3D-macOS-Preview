import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { RemotePairing, useRemotePairingStatus } from '../features/phone/RemotePairing';
import { remotePairingConfigured } from '../features/phone/remoteConfig';

interface GenieLinkPanelProps {
  disabled?: boolean;
  onImagesReceived: (files: File[]) => void | Promise<void>;
}

export interface GenieLinkPanelHandle {
  open: () => void;
}

interface LinkSession {
  url: string;
  qrSvg: string;
  port: number;
}

interface ImageReadyEvent {
  transferId: string;
  name: string;
  size: number;
}

interface ClaimedImage {
  name: string;
  mimeType: string;
  dataBase64: string;
}

function decodeImage(image: ClaimedImage): File {
  const binary = atob(image.dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new File([bytes], image.name, { type: image.mimeType, lastModified: Date.now() });
}

function formatModernQrSvg(rawSvg: string): string {
  if (!rawSvg) return '';
  // 1. Convert background rect to transparent so the dark blue gradient shines through
  let svg = rawSvg.replace(/<rect[^>]*fill="(?:#ffffff|#fff)"[^>]*\/?>/gi, '<rect width="100%" height="100%" fill="transparent"/>');
  // 2. Convert dark modules to pure crisp white
  svg = svg.replace(/fill="(?:#0b1020|#000000|#000)"/gi, 'fill="#ffffff"');
  return svg;
}

export const GenieLinkPanel = React.forwardRef<GenieLinkPanelHandle, GenieLinkPanelProps>(({ disabled = false, onImagesReceived }, ref) => {
  const [open, setOpen] = useState(false);
  const [remoteTarget, setRemoteTarget] = useState<HTMLDivElement | null>(null);
  const [session, setSession] = useState<LinkSession | null>(null);
  const [phoneConnected, setPhoneConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [received, setReceived] = useState(0);
  const [copiedLink, setCopiedLink] = useState('');
  const phoneButton = useRef<HTMLButtonElement>(null);
  const deliveryQueue = useRef(Promise.resolve());
  const lastHeartbeat = useRef(0);
  const { state: remoteConnectionState, hasPairedDevices, hasPendingRequests } = useRemotePairingStatus();
  const isOnline = phoneConnected || remoteConnectionState === 'connected';
  const isConnecting = !isOnline && (
    hasPendingRequests ||
    (hasPairedDevices && ['checking', 'connecting', 'retrying', 'awaiting_approval'].includes(remoteConnectionState))
  );
  const isOffline = !isOnline && !isConnecting && hasPairedDevices;
  const phoneButtonLabel = isOnline
    ? 'Remote online'
    : isConnecting
      ? 'Connecting…'
      : isOffline
        ? 'Remote offline'
        : 'Connect phone';
  const phoneButtonHint = isOnline
    ? 'Your phone is online and connected to this app. Open phone options.'
    : isConnecting
      ? 'Connecting to your paired phone. Open phone options.'
      : isOffline
        ? 'A phone is paired with this app and currently offline. Open phone options.'
        : 'Pair a phone to send photos to this app.';

  useEffect(() => {
    if (hasPendingRequests && !disabled) {
      setOpen(true);
    }
  }, [hasPendingRequests, disabled]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlistenImage: (() => void) | undefined;
    let unlistenConnected: (() => void) | undefined;
    let resumed = false;
    let resuming = false;
    const imageListener = listen<ImageReadyEvent>('genie-link:image-ready', event => {
      lastHeartbeat.current = Date.now();
      setPhoneConnected(true);
      deliveryQueue.current = deliveryQueue.current.then(async () => {
        if (disposed) return;
        try {
          const claimed = await invoke<ClaimedImage>('genie_link_claim_image', { transferId: event.payload.transferId });
          if (disposed) return;
          await onImagesReceived([decodeImage(claimed)]);
          setOpen(false);
          setReceived(count => count + 1);
          setError('');
        } catch (claimError) {
          if (!disposed) setError(`A phone image could not be added: ${String(claimError)}`);
        }
      });
    }).then(stop => disposed ? stop() : (unlistenImage = stop));

    const resume = async () => {
      if (disposed || resumed || resuming || !unlistenConnected) return;
      resuming = true;
      try {
        await imageListener;
        if (disposed) return;
        const remembered = await invoke<LinkSession | null>('genie_link_resume');
        if (!disposed) {
          if (remembered) setSession(remembered);
          resumed = true;
          setError('');
        }
      } catch (resumeError) {
        if (!disposed) setError(String(resumeError));
      } finally {
        resuming = false;
      }
    };
    listen('genie-link:client-connected', () => {
      if (!disposed) { lastHeartbeat.current = Date.now(); setPhoneConnected(true); }
    }).then(stop => {
      if (disposed) { stop(); return; }
      unlistenConnected = stop;
      void resume();
    });

    const heartbeatTimer = window.setInterval(() => {
      if (Date.now() - lastHeartbeat.current > 20000) setPhoneConnected(false);
      void resume();
    }, 5000);
    return () => {
      window.clearInterval(heartbeatTimer);
      disposed = true;
      unlistenImage?.();
      unlistenConnected?.();
    };
  }, [onImagesReceived]);

  const start = useCallback(async (refresh = false) => {
    if (!isTauri()) {
      setError('Genie3D Link is available in the installed desktop app.');
      setOpen(true);
      return;
    }
    setOpen(true);
    setBusy(true);
    setError('');
    setPhoneConnected(false);
    try {
      if (refresh) {
        await invoke('genie_link_stop');
        setSession(null);
      }
      const next = await invoke<LinkSession>('genie_link_start');
      setSession(next);
      setReceived(0);
    } catch (startError) {
      setError(String(startError));
    } finally {
      setBusy(false);
    }
  }, []);

  useImperativeHandle(ref, () => ({
    open: () => {
      if (disabled) return;
      if (remotePairingConfigured || session) setOpen(true);
      else void start();
    },
  }), [disabled, session, start]);

  const stop = async () => {
    setBusy(true);
    try {
      if (isTauri()) await invoke('genie_link_stop');
      setSession(null);
      setPhoneConnected(false);
      setOpen(false);
      setError('');
    } finally {
      setBusy(false);
    }
  };

  const qrSource = session ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(formatModernQrSvg(session.qrSvg))}` : '';
  const buttonDotColor = isOnline
    ? '#63d7ae'
    : isConnecting
      ? '#70aaff'
      : isOffline
        ? 'rgba(148, 163, 184, 0.55)'
        : '';

  return (
    <>
      <button
        ref={phoneButton}
        type="button"
        disabled={disabled}
        onClick={() => remotePairingConfigured || session ? setOpen(true) : void start()}
        aria-label={`${phoneButtonLabel}. ${phoneButtonHint}`}
        title={phoneButtonHint}
        style={{
          border: isOnline
            ? '1px solid rgba(86, 219, 172, .32)'
            : isConnecting
              ? '1px solid rgba(112, 170, 255, .36)'
              : isOffline
                ? '1px solid rgba(148, 163, 184, .24)'
                : '1px solid rgba(112, 170, 255, .22)',
          color: isOnline ? '#9de2c8' : isConnecting ? '#b8d4ff' : undefined,
          background: isOnline
            ? 'rgba(54, 180, 137, .08)'
            : isConnecting
              ? 'rgba(112, 170, 255, .10)'
              : 'rgba(13, 20, 34, .62)',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? .5 : 1,
          position: 'relative',
          zIndex: 2,
        }}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
          style={{ display: 'block', flexShrink: 0 }}>
          <rect x="3" y="3" width="7" height="7" rx="1.6" />
          <rect x="14" y="3" width="7" height="7" rx="1.6" />
          <rect x="3" y="14" width="7" height="7" rx="1.6" />
          <g fill="currentColor" stroke="none">
            <rect x="5.5" y="5.5" width="2" height="2" rx=".45" />
            <rect x="16.5" y="5.5" width="2" height="2" rx=".45" />
            <rect x="5.5" y="16.5" width="2" height="2" rx=".45" />
          </g>
          <path d="M14 14h3v3h4M14 17v4h3M21 14v.5M21 20v1h-1" />
        </svg>
        <span>
          {phoneButtonLabel}
        </span>
        {buttonDotColor && (
          <span
            aria-hidden="true"
            style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              background: buttonDotColor,
              boxShadow: isOnline ? '0 0 10px #63d7ae' : undefined,
            }}
          />
        )}
      </button>

      <RemotePairing target={remoteTarget} visible={open && remotePairingConfigured} />
      {open && typeof document !== 'undefined' && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="genie-link-title"
          onMouseDown={event => { if (event.target === event.currentTarget && !session) setOpen(false); }}
          style={{
            // Anchor to the workflow, whose bounds already exclude the dock and explorer.
            position: phoneButton.current?.closest('.project-workflow-content') ? 'absolute' : 'fixed',
            inset: 0, zIndex: 20000, display: 'grid', gridTemplateRows: 'minmax(0, 1fr)', placeItems: 'center', padding: 24,
            background: 'var(--popup-backdrop)',
          }}
        >
          <div style={{
            position: 'relative', width: 'min(384px, 100%)', borderRadius: 24, padding: '20px 22px', maxHeight: '100%', overflowY: 'auto',
            border: '1px solid rgba(151, 187, 237, .24)',
            background: 'var(--popup-glass-background)',
            backdropFilter: 'var(--popup-glass-filter)',
            WebkitBackdropFilter: 'var(--popup-glass-filter)',
            boxShadow: '0 32px 90px rgba(0,0,0,.4), inset 0 1px 0 rgba(255,255,255,.07)', color: 'var(--text-primary)',
          }}>
            <div style={{ textAlign: 'center', paddingInline: 28 }}>
              <h2 id="genie-link-title" style={{ fontSize: 19, fontWeight: 650, letterSpacing: '-.025em', margin: 0, lineHeight: 1.25 }}>Connect your phone</h2>
              <p style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: '4px 0 0', lineHeight: 1.35 }}>
                {remotePairingConfigured
                  ? 'Scan with your phone camera or enter the code in Companion.'
                  : 'Connect the phone to the same Wi-Fi, then scan this code.'}
              </p>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setOpen(false)}
                style={{ position: 'absolute', top: 12, right: 12, width: 32, height: 32, display: 'grid', placeItems: 'center', padding: 0, border: 0, borderRadius: 10, color: 'rgba(255,255,255,.82)', background: 'transparent', cursor: 'pointer' }}
              >
                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="m6 6 12 12M18 6 6 18" />
                </svg>
              </button>
            </div>

            <div ref={setRemoteTarget} />
            <div hidden={remotePairingConfigured}>
            {/* Central content area - Clean white QR code directly on modal background, no extra borders or animations */}
            <div style={{
              minHeight: 260,
              marginTop: 16,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
            }}>
              {busy && (
                <div style={{ color: 'var(--text-muted)', fontSize: 14 }}>Starting local connection…</div>
              )}

              {!busy && session && (
                <button
                  type="button"
                  aria-label="Refresh pairing QR code"
                  title="Reset pairing and forget previously paired phones"
                  disabled={busy}
                  onClick={() => void start(true)}
                  style={{ display: 'block', padding: 0, border: 0, background: 'transparent', cursor: 'pointer' }}
                >
                  <img
                    src={qrSource}
                    width={240}
                    height={240}
                    alt="Genie3D Link pairing QR code"
                    style={{ display: 'block' }}
                  />
                </button>
              )}

              {!busy && !session && (
                <div style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  textAlign: 'center',
                  gap: 14,
                  padding: '24px 0',
                }}>
                  <button
                    type="button"
                    onClick={() => void start()}
                    title="Reset pairing"
                    aria-label="Reset pairing"
                    style={{
                      width: 52,
                      height: 52,
                      borderRadius: '50%',
                      border: '1px solid rgba(255, 255, 255, 0.16)',
                      background: 'rgba(255, 255, 255, 0.06)',
                      color: '#ffffff',
                      display: 'grid',
                      placeItems: 'center',
                      cursor: 'pointer',
                      transition: 'background 0.15s ease',
                    }}
                    onMouseEnter={e => { e.currentTarget.style.background = 'rgba(255, 255, 255, 0.12)'; }}
                    onMouseLeave={e => { e.currentTarget.style.background = 'rgba(255, 255, 255, 0.06)'; }}
                  >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.19" />
                    </svg>
                  </button>

                  <div style={{ fontSize: 17, fontWeight: 650, color: '#f1f5f9' }}>
                    {error || 'Pairing expired'}
                  </div>
                </div>
              )}
            </div>

            {session && (
              <>
                <div role="status" style={{ marginTop: 14, display: 'flex', justifyContent: 'center', color: 'var(--text-muted)', fontSize: 12 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: phoneConnected ? '#9de2c8' : 'var(--text-muted)' }}>
                    {phoneConnected && <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: '#63d7ae', boxShadow: '0 0 8px #63d7ae' }} />}
                    {phoneConnected ? (received ? `Phone connected · ${received} received` : 'Phone connected') : 'Waiting for phone'}
                  </span>
                </div>
                <div style={{ textAlign: 'center', marginTop: 6 }}>
                  <button type="button" onClick={() => void navigator.clipboard.writeText(session.url).then(() => setCopiedLink(session.url)).catch(() => setError('Could not copy the link. Please scan the QR code.'))} style={{ minHeight: 36, padding: '0 10px', border: 0, color: 'var(--text-secondary)', background: 'transparent', cursor: 'pointer', fontSize: 12, textDecoration: 'underline', textUnderlineOffset: 3 }}>{copiedLink === session.url ? 'Link copied' : 'Copy connection link'}</button>
                </div>
              </>
            )}
            {error && session && <p role="alert" style={{ margin: '12px 0 0', color: '#ff9b91', fontSize: 12, lineHeight: 1.45 }}>{error}</p>}
            {((!session && !busy) || (session && phoneConnected)) && <div style={{ marginTop: 16, display: 'flex', gap: 10 }}>
              {!session && !busy && (
                <button
                  type="button"
                  onClick={() => void start()}
                  style={{
                    flex: 1,
                    minHeight: 44,
                    border: 0,
                    borderRadius: 14,
                    color: 'white',
                    background: 'linear-gradient(100deg, #287fe7, #6b55e8)',
                    cursor: 'pointer',
                    fontWeight: 700,
                  }}
                >
                  Start new pairing
                </button>
              )}
              {session && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void stop()}
                  style={{
                    flex: 1,
                    minHeight: 44,
                    borderRadius: 14,
                    border: '1px solid rgba(255, 111, 99, .2)',
                    color: '#ffaaa2',
                    background: 'rgba(177, 54, 44, .08)',
                    cursor: 'pointer',
                    fontWeight: 650,
                    transition: 'all 0.15s ease',
                  }}
                  onMouseEnter={e => {
                    e.currentTarget.style.background = 'rgba(177, 54, 44, .14)';
                  }}
                  onMouseLeave={e => {
                    e.currentTarget.style.background = 'rgba(177, 54, 44, .08)';
                  }}
                >
                  Forget phone
                </button>
              )}
            </div>}
            </div>
          </div>
        </div>,
        phoneButton.current?.closest('.project-workflow-content') ?? document.body
      )}
    </>
  );
});

GenieLinkPanel.displayName = 'GenieLinkPanel';
