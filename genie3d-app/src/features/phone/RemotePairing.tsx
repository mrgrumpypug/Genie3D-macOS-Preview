import { companionWorkspace } from './workspaceDesktop';
import { dispatchHeadlessWorkspaceCommand, forwardRemoteInputToBackend } from './headlessWorkspaceBridge';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { createPortal } from 'react-dom';
import { listen } from '@tauri-apps/api/event';
import { DirectDesktop } from './directDesktop';
import type { DirectConnectionState } from './directDesktop';
import { DIRECT_PREFIX, formatDirectInvitation } from './directProtocol';
import { PeerDesktop } from './peerDesktop';
import { PEER_SERVICE } from './peerDiscovery';
import { RemoteGeneration } from './remoteGeneration';
import { RemoteDesktop } from './remoteDesktop';
import type { DesktopTrust, PairRequest } from './remoteDesktop';
import { toBase64 } from './remoteClient';
import type { UploadImageMetadata } from './remoteClient';
import { companion, remotePairingConfigured } from './remoteConfig';

interface Runtime {
  engine: RemoteDesktop | null;
  tlsPin: string;
  state: DirectConnectionState;
  requests: PairRequest[];
  devices: DesktopTrust['devices'];
  error: string;
  ready: boolean;
  setError: (value: string) => void;
  retry: () => void;
}
const RuntimeContext = createContext<Runtime>({
  engine: null,
  tlsPin: '',
  state: 'off',
  requests: [],
  devices: {},
  error: '',
  ready: false,
  setError: () => {},
  retry: () => {},
});

export interface PairedDeviceGroup {
  key: string;
  name: string;
  ids: string[];
}

export function groupPairedDevices(devices: DesktopTrust['devices']): PairedDeviceGroup[] {
  const groups = new Map<string, PairedDeviceGroup>();
  for (const [id, device] of Object.entries(devices)) {
    const displayName = device.name.trim() || 'Paired phone';
    const key = device.name.trim().toLowerCase() || id;
    const existing = groups.get(key);
    if (existing) {
      existing.ids.push(id);
    } else {
      groups.set(key, { key, name: displayName, ids: [id] });
    }
  }
  return [...groups.values()];
}

function getConnectionStatusPill(
  state: DirectConnectionState,
  hasPairedDevices: boolean,
  ready: boolean,
  hasNetworkError: boolean,
): {
  label: string;
  dotColor: string;
  textColor: string;
  background: string;
  border: string;
  glow: boolean;
  showRetry: boolean;
} {
  if (state === 'connected') {
    return {
      label: 'Remote online',
      dotColor: '#63d7ae',
      textColor: '#9de2c8',
      background: 'rgba(54, 180, 137, .12)',
      border: 'rgba(86, 219, 172, .32)',
      glow: true,
      showRetry: false,
    };
  }
  if (state === 'awaiting_approval') {
    return {
      label: 'Confirm matching code',
      dotColor: '#70aaff',
      textColor: '#b8d4ff',
      background: 'rgba(112, 170, 255, .12)',
      border: 'rgba(112, 170, 255, .34)',
      glow: false,
      showRetry: false,
    };
  }
  if (state === 'checking' || state === 'connecting' || state === 'retrying') {
    return {
      label: 'Connecting…',
      dotColor: '#70aaff',
      textColor: '#b8d4ff',
      background: 'rgba(112, 170, 255, .10)',
      border: 'rgba(112, 170, 255, .28)',
      glow: false,
      showRetry: false,
    };
  }
  if (!ready && hasNetworkError) {
    return {
      label: 'Waiting for network',
      dotColor: 'rgba(148, 163, 184, 0.55)',
      textColor: 'var(--text-secondary)',
      background: 'rgba(148, 163, 184, .08)',
      border: 'rgba(148, 163, 184, .22)',
      glow: false,
      showRetry: true,
    };
  }
  if (hasPairedDevices) {
    return {
      label: 'Remote offline · Waiting for phone',
      dotColor: 'rgba(148, 163, 184, 0.55)',
      textColor: 'var(--text-secondary)',
      background: 'rgba(148, 163, 184, .08)',
      border: 'rgba(148, 163, 184, .22)',
      glow: false,
      showRetry: false,
    };
  }
  return {
    label: 'Ready to pair',
    dotColor: 'rgba(148, 163, 184, 0.55)',
    textColor: 'var(--text-secondary)',
    background: 'rgba(255, 255, 255, .05)',
    border: 'rgba(255, 255, 255, .12)',
    glow: false,
    showRetry: false,
  };
}

export function useRemotePairingStatus() {
  const { state, devices, requests } = useContext(RuntimeContext);
  const pairedDeviceCount = groupPairedDevices(devices).length;
  return {
    state,
    hasPairedDevices: pairedDeviceCount > 0,
    pairedDeviceCount,
    hasPendingRequests: requests.length > 0,
  };
}

export function RemotePairingProvider({ children }: { children: ReactNode }) {
  const [engine, setEngine] = useState<RemoteDesktop | null>(null);
  const [tlsPin, setTlsPin] = useState('');
  const [state, setState] = useState<DirectConnectionState>('off');
  const saveTail = useRef<Promise<void>>(Promise.resolve());
  const lifecycle = useRef<Promise<void>>(Promise.resolve());
  const [requests, setRequests] = useState<PairRequest[]>([]);
  const [devices, setDevices] = useState<DesktopTrust['devices']>({});
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    setEngine(null);
    setTlsPin('');
    setError('');
    setState('retrying');
    setAttempt(value => value + 1);
  }, []);
  useEffect(() => {
    if (!remotePairingConfigured || !isTauri()) {
      setState('off');
      return;
    }
    let disposed = false;
    let runningPeer: PeerDesktop | null = null;
    let runningDirect: DirectDesktop | null = null;
    let unlisten: (() => void) | undefined;
    let unlistenHw: (() => void) | undefined;
    let telemetrySource: EventSource | null = null;
    let listenerStarted = false;
    let latestTelemetry: unknown = undefined;
    const generation = new RemoteGeneration();
    setState(attempt > 0 ? 'retrying' : 'checking');

    const savePeer = async (value: DesktopTrust) => {
      const serialized = JSON.stringify(value);
      const next = saveTail.current.catch(() => {}).then(() => invoke<void>('genie_link_remote_save', { value: serialized, peer: true }));
      saveTail.current = next;
      await next;
      if (!disposed) setDevices({ ...value.devices });
    };

    lifecycle.current = lifecycle.current.catch(() => {}).then(async () => {
      if (disposed) return;
      if (attempt > 0) setState('checking');
      try {
        const pwa = new URL(companion);
        if (pwa.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(pwa.hostname)) throw new Error('Companion URL must use HTTPS.');

        const onReceiveFile = async (file: File, device: string, transfer: string, metadata?: UploadImageMetadata) => {
          if (disposed) throw new Error('Desktop is closing. Send the photo again.');
          await invoke('genie_link_remote_receive', { name: file.name, mime: file.type, dataBase64: toBase64(new Uint8Array(await file.arrayBuffer())) });
          generation.remember(device, transfer, file);
          companionWorkspace.receive(device, transfer, file, metadata);
          void forwardRemoteInputToBackend(device, file).catch(() => {});
        };

        // Start the established peer engine; direct reachability depends on the network.
        const savedPeer = await invoke<string | null>('genie_link_remote_load', { peer: true });
        let peerTrust: DesktopTrust;
        try {
          const parsed = savedPeer ? JSON.parse(savedPeer) : null;
          peerTrust = parsed && parsed.service === PEER_SERVICE && parsed.identity?.privateKey && parsed.desktopId && parsed.devices
            ? parsed
            : await PeerDesktop.register();
        } catch {
          peerTrust = await PeerDesktop.register();
        }
        if (disposed) return;
        await savePeer(peerTrust);
        if (disposed) return;

        const peerEngine = new PeerDesktop(
          peerTrust,
          savePeer,
          onReceiveFile,
          items => { if (!disposed) setRequests(items); },
          message => { if (!disposed && message) setError(message); },
          (value, device) => generation.start(device, value),
          async (id, device) => generation.status(device, id),
          nextState => { if (!disposed) setState(nextState); },
        );
        peerEngine.setWorkspaceHandler((device, command, direct) => dispatchHeadlessWorkspaceCommand(device, command, { direct }));
        peerEngine.setTelemetryProvider(() => latestTelemetry);
        runningPeer = peerEngine;
        peerEngine.start();
        setEngine(peerEngine);
        setError('');

        // Forward 1 Hz NVML/RAM/CPU hardware stats to backend telemetry_hub
        void listen<unknown>('hardware-stats', ev => {
          if (disposed) return;
          void fetch('http://127.0.0.1:8765/internal/hardware-stats', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(ev.payload),
          }).catch(() => {});
        }).then(fn => {
          if (disposed) fn();
          else unlistenHw = fn;
        }).catch(() => {});

        // Stream backend headless telemetry & preview_ready events to open WebRTC DataChannels
        try {
          telemetrySource = new EventSource('http://127.0.0.1:8765/remote-sessions/_global/telemetry/stream');
          telemetrySource.onmessage = ev => {
            if (disposed) return;
            try {
              const parsed = JSON.parse(ev.data);
              if (parsed.telemetry) latestTelemetry = parsed.telemetry;
              const topic = typeof parsed.topic === 'string' ? parsed.topic : 'telemetry';
              const targetDevices = parsed.deviceId && parsed.deviceId !== '_global'
                ? [String(parsed.deviceId)]
                : Object.keys(peerEngine.trust.devices);
              for (const devId of targetDevices) {
                void peerEngine.pushEvent(devId, topic, parsed.telemetry || parsed);
              }
            } catch {}
          };
        } catch {}

        // Best-effort optional DirectDesktop listener when UPnP or companion-direct.json is present
        void (async () => {
          try {
            unlisten = await listen<{ id: string; body: unknown }>('genie-direct:request', event => {
              void (async () => {
                let reply: unknown;
                try {
                  if (!runningDirect || disposed) throw new Error('Desktop connection is starting or closed. Retry shortly.');
                  reply = await runningDirect.dispatch(event.payload.body);
                } catch (cause) { reply = { error: cause instanceof Error ? cause.message : 'Companion request failed.' }; }
                await invoke('companion_direct_reply', { id: event.payload.id, body: reply });
              })().catch(() => {});
            });
            if (disposed) { unlisten(); return; }
            const started = await invoke<string | { address: string; tlsPin?: string }>('companion_direct_start');
            const address = typeof started === 'string' ? started : started.address;
            const pin = typeof started === 'string' ? '' : (started.tlsPin || '');
            listenerStarted = true;
            if (disposed) return;
            const savedDirect = await invoke<string | null>('genie_link_remote_load', { direct: true });
            const directTrust: DesktopTrust = savedDirect ? JSON.parse(savedDirect) : await DirectDesktop.register(address);
            directTrust.service = DIRECT_PREFIX + address;
            const saveDirect = async (value: DesktopTrust) => {
              const serialized = JSON.stringify(value);
              await invoke<void>('genie_link_remote_save', { value: serialized, direct: true });
            };
            await saveDirect(directTrust);
            if (disposed) return;
            runningDirect = new DirectDesktop(
              directTrust,
              saveDirect,
              onReceiveFile,
              items => { if (!disposed && items.length) setRequests(items); },
              () => {},
              (value, device) => generation.start(device, value),
              async (id, device) => generation.status(device, id),
            );
            runningDirect.setWorkspaceHandler((device, command, direct) => dispatchHeadlessWorkspaceCommand(device, command, { direct }));
            runningDirect.setTelemetryProvider(() => latestTelemetry);
            setTlsPin(pin);
            runningDirect.start();
          } catch {
            // Normal on routers without UPnP; PeerDesktop remains active and ready to pair.
            unlisten?.();
            unlisten = undefined;
          }
        })();
      } catch (cause) {
        if (listenerStarted) { await invoke('companion_direct_stop'); listenerStarted = false; }
        unlisten?.();
        if (!disposed) {
          setState('unavailable');
          setError(String(cause));
        }
      }
    });
    return () => {
      disposed = true; runningPeer?.stop(); runningDirect?.stop(); generation.stop(); unlisten?.(); unlistenHw?.(); telemetrySource?.close();
      lifecycle.current = lifecycle.current.catch(() => {}).then(async () => { unlisten?.(); if (listenerStarted) { await invoke('companion_direct_stop'); listenerStarted = false; } });
    };
  }, [attempt]);
  return <RuntimeContext.Provider value={{ engine, tlsPin, state, requests, devices, error, ready: Boolean(engine), setError, retry }}>{children}</RuntimeContext.Provider>;
}

export function RemotePairing({ visible, target }: { visible: boolean; target: HTMLElement | null }) {
  const { engine, tlsPin, state, requests, devices, error, ready, retry } = useContext(RuntimeContext);
  const [code, setCode] = useState<{ code: string; expiresAt: number; url: string; svg: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const refreshSeq = useRef(0);
  const inFlight = useRef(false);
  const refresh = useCallback(async (keepExisting = false) => {
    if (!engine || inFlight.current) return;
    const seq = ++refreshSeq.current;
    inFlight.current = true;
    setBusy(true);
    setActionError('');
    if (!keepExisting) setCode(null);
    try {
      const next = await engine.code();
      let invitationUrl: string;
      if (engine.trust.service.startsWith(DIRECT_PREFIX)) {
        invitationUrl = formatDirectInvitation(companion, {
          address: engine.trust.service.slice(DIRECT_PREFIX.length),
          code: next.code,
          publicKey: engine.trust.identity.publicKey,
          ...(tlsPin ? { tlsPin } : {}),
        });
      } else {
        const url = new URL(companion);
        url.hash = new URLSearchParams({ code: next.code }).toString();
        invitationUrl = url.toString();
      }
      const svg = await invoke<string>('genie_link_remote_qr', { url: invitationUrl });
      if (refreshSeq.current !== seq) return;
      setNow(Date.now());
      setCode({ ...next, url: invitationUrl, svg });
    } catch (cause) {
      if (refreshSeq.current === seq) {
        setCode(null);
        setActionError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (refreshSeq.current === seq) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }, [engine, tlsPin]);
  useEffect(() => {
    refreshSeq.current += 1;
    inFlight.current = false;
    setCode(null);
    setActionError('');
    setBusy(false);
    return () => {
      refreshSeq.current += 1;
      inFlight.current = false;
    };
  }, [engine]);
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    setActionError('');
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [visible]);
  useEffect(() => {
    if (visible || !code) return;
    const remainingMs = Math.max(0, code.expiresAt - Date.now());
    const timer = setTimeout(() => setCode(null), remainingMs);
    return () => clearTimeout(timer);
  }, [visible, code]);
  async function decide(item: PairRequest, approved: boolean) {
    setBusy(true);
    setActionError('');
    try { await engine?.decide(item, approved); if (approved) setCode(null); }
    catch (cause) { setActionError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  async function forgetGroup(ids: string[]) {
    if (!engine) return;
    setBusy(true);
    setActionError('');
    try {
      for (const id of ids) {
        await engine.revoke(id);
      }
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  const seconds = code ? Math.max(0, Math.ceil((code.expiresAt - now) / 1000)) : 0;
  useEffect(() => {
    if (!visible || !ready || requests.length > 0 || busy || actionError) return;
    if (!code || seconds <= 1) {
      const keepExisting = Boolean(code && code.expiresAt > Date.now());
      void refresh(keepExisting);
    }
  }, [visible, ready, requests.length, busy, actionError, code, seconds, refresh]);
  const pairedGroups = groupPairedDevices(devices);
  const statusPill = getConnectionStatusPill(state, pairedGroups.length > 0, ready, Boolean(error));
  const deviceOnline = state === 'connected';
  if (!target) return null;
  return createPortal(<section hidden={!visible} aria-label="Companion 2.0 pairing" style={{ textAlign: 'center', paddingTop: 10 }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 4 }}>
      <div
        role="status"
        aria-label="Connection state"
        data-state={state}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 7,
          padding: '4px 10px',
          borderRadius: 999,
          fontSize: 12,
          fontWeight: 600,
          color: statusPill.textColor,
          background: statusPill.background,
          border: `1px solid ${statusPill.border}`,
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            background: statusPill.dotColor,
            boxShadow: statusPill.glow ? `0 0 8px ${statusPill.dotColor}` : undefined,
          }}
        />
        <span>{statusPill.label}</span>
      </div>
      {remotePairingConfigured && statusPill.showRetry && (
        <button
          type="button"
          onClick={retry}
          style={{
            padding: '3px 9px',
            borderRadius: 999,
            border: '1px solid rgba(112, 170, 255, .28)',
            background: 'rgba(112, 170, 255, .1)',
            color: '#b8d4ff',
            fontSize: 11.5,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          Retry
        </button>
      )}
    </div>
    {requests.map(item => (
      <div
        key={item.id}
        style={{
          marginTop: 10,
          padding: '14px 16px',
          border: '1.5px solid rgba(99, 215, 174, .45)',
          background: 'rgba(54, 180, 137, .10)',
          borderRadius: 16,
          textAlign: 'center',
        }}
      >
        <div style={{ fontSize: 14, fontWeight: 650, color: 'var(--text-primary)', marginBottom: 4 }}>{item.name}</div>
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>Confirm this 6-digit number matches your phone</div>
        <div style={{ fontSize: 30, fontWeight: 800, letterSpacing: '.16em', lineHeight: 1.15, color: '#fff', fontVariantNumeric: 'tabular-nums', userSelect: 'text' }}>
          {item.number}
        </div>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 10, marginTop: 14 }}>
          <button className="btn btn-ghost" type="button" disabled={busy} onClick={() => void decide(item, false)} style={{ minHeight: 34, padding: '0 14px', fontSize: 12.5 }}>
            Decline
          </button>
          <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void decide(item, true)} style={{ minHeight: 34, padding: '0 14px', fontSize: 12.5 }}>
            Confirm & Pair
          </button>
        </div>
      </div>
    ))}
    {!requests.length && code && (seconds > 0 || busy) && (
      <>
        <img
          width={184}
          height={184}
          alt="Companion 2.0 pairing QR code"
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(code.svg)}`}
          style={{ display: 'block', margin: '10px auto 6px' }}
        />
        <div
          aria-label="Pairing code"
          style={{
            textAlign: 'center',
            fontSize: 28,
            fontWeight: 800,
            letterSpacing: '.14em',
            lineHeight: 1.2,
            margin: '4px 0',
            color: '#fff',
            fontVariantNumeric: 'tabular-nums',
            userSelect: 'text',
            textTransform: 'uppercase',
          }}
        >
          {code.code.replace(/\s*-\s*/, ' - ')}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, marginTop: 4, fontSize: 12, color: 'var(--text-muted)' }}>
          <span>Expires in {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
          {remotePairingConfigured && (
            <>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                disabled={busy || !ready}
                onClick={() => void refresh(true)}
                style={{
                  padding: '2px 8px',
                  borderRadius: 8,
                  border: '1px solid rgba(255, 255, 255, .14)',
                  background: 'rgba(255, 255, 255, .05)',
                  color: 'var(--text-secondary)',
                  fontSize: 11.5,
                  fontWeight: 600,
                  cursor: busy || !ready ? 'default' : 'pointer',
                  opacity: busy || !ready ? 0.55 : 1,
                }}
              >
                {busy ? 'Refreshing…' : 'New code'}
              </button>
            </>
          )}
        </div>
      </>
    )}
    {!requests.length && (!code || (seconds === 0 && !busy)) && remotePairingConfigured && (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, marginTop: 12, fontSize: 12, color: 'var(--text-muted)' }}>
        {actionError ? (
          <button
            type="button"
            disabled={!ready}
            onClick={() => void refresh(false)}
            style={{
              padding: '4px 12px',
              borderRadius: 8,
              border: '1px solid rgba(255, 255, 255, .14)',
              background: 'rgba(255, 255, 255, .06)',
              color: 'var(--text-primary)',
              fontSize: 11.5,
              fontWeight: 600,
              cursor: !ready ? 'default' : 'pointer',
              opacity: !ready ? 0.55 : 1,
            }}
          >
            Try again
          </button>
        ) : (
          <span>Preparing pairing code…</span>
        )}
      </div>
    )}
    {!remotePairingConfigured && <p role="status" style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>Peer pairing is not configured in this build.</p>}
    {pairedGroups.map(group => (
      <div
        key={group.key}
        data-testid="paired-device-row"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginTop: 12,
          padding: '7px 10px',
          borderRadius: 12,
          background: 'rgba(255,255,255,.04)',
          gap: 8,
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span
            style={deviceOnline
              ? { fontSize: 10.5, padding: '2px 7px', borderRadius: 999, background: 'rgba(54, 180, 137, 0.14)', color: '#63d7ae', border: '1px solid rgba(54, 180, 137, 0.3)', fontWeight: 600, flexShrink: 0 }
              : { fontSize: 10.5, padding: '2px 7px', borderRadius: 999, background: 'rgba(148, 163, 184, 0.12)', color: 'rgba(148, 163, 184, 0.85)', border: '1px solid rgba(148, 163, 184, 0.22)', fontWeight: 600, flexShrink: 0 }}
          >
            {deviceOnline ? 'Online' : 'Offline'}
          </span>
          <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {group.name}
          </span>
        </span>
        <button
          className="btn btn-ghost"
          type="button"
          disabled={busy}
          onClick={() => void forgetGroup(group.ids)}
          style={{ minHeight: 28, padding: '0 10px', fontSize: 11.5, borderRadius: 8, flexShrink: 0 }}
        >
          Forget
        </button>
      </div>
    ))}
    {actionError && <p role="alert" style={{ color: '#ff9b91', fontSize: 12, margin: '8px 0 0' }}>{actionError}</p>}
  </section>, target);
}
