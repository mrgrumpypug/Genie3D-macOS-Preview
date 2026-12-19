import { DIRECT_PREFIX, directAddress, directInvitation } from './directProtocol.ts';
import type { KnownDirectComputer } from './directProtocol.ts';
import { DiscoveryRoom, PEER_SERVICE, codeSecret } from './peerDiscovery.ts';
import type { Introduction } from './peerDiscovery.ts';
// Protocol v2. Mirrored into desktop src/features/phone/remoteClient.ts and packages/pairing-client/client.ts.
// P-256 ECDH -> HKDF-SHA256 -> direction-specific AES-256-GCM.
// Compare the six-digit SAS on BOTH devices before desktop approval.
export interface Identity { privateKey: JsonWebKey; publicKey: string }
export interface RemoteDevice {
  service: string; deviceId: string; deviceToken: string; identity: Identity;
  desktopPublicKey: string; name: string;
  tlsPin?: string;
}
export type ConnectionRoute = 'direct_https' | 'direct_lan' | 'direct_p2p' | 'relayed' | 'signaling_only';
export const MAX_IMAGE = 32 * 1024 * 1024;
export const CHUNK_SIZE = 16 * 1024;
export type UploadMode = 'compressed' | 'original';
export interface UploadImageMetadata {
  uploadMode?: UploadMode;
  originalWidth?: number;
  originalHeight?: number;
  originalBytes?: number;
  encodedWidth?: number;
  encodedHeight?: number;
  encodedBytes?: number;
  exifBaked?: boolean;
}
export interface UploadOptions extends UploadImageMetadata {
  directOnly?: boolean;
  transferId?: string;
  signal?: AbortSignal;
  waitUntilReady?: () => Promise<void>;
  onCommit?: () => void;
  metadata?: UploadImageMetadata;
}
function sanitizeUploadMetadata(options: UploadOptions): UploadImageMetadata {
  const meta = options.metadata;
  const uploadMode = options.uploadMode !== undefined ? options.uploadMode : meta?.uploadMode;
  const exifBaked = options.exifBaked !== undefined ? options.exifBaked : meta?.exifBaked;
  const out: UploadImageMetadata = {};
  if (uploadMode === 'compressed' || uploadMode === 'original') out.uploadMode = uploadMode;
  for (const key of ['originalWidth', 'originalHeight', 'originalBytes', 'encodedWidth', 'encodedHeight', 'encodedBytes'] as const) {
    const val = options[key] !== undefined ? options[key] : meta?.[key];
    if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) out[key] = val;
  }
  if (typeof exifBaked === 'boolean') out.exifBaked = exifBaked;
  return out;
}
export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason || new DOMException('Transfer cancelled.', 'AbortError'));
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}
export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302'] },
  { urls: ['stun:stun.cloudflare.com:3478'] },
];

const utf8 = new TextEncoder();
export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(text);
}
export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), c => c.charCodeAt(0));
}
export function serviceUrl(value: string): string {
  const url = new URL(value);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Pairing service must use HTTPS (localhost allowed for development).');
  return url.origin;
}
export async function api<T = any>(service: string, path: string, token = '', body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${serviceUrl(service)}${path}`, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000), cache: 'no-store',
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || `Pairing service error ${response.status}`), { status: response.status });
  return data as T;
}
export async function createIdentity(): Promise<Identity> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return { privateKey: await crypto.subtle.exportKey('jwk', keys.privateKey), publicKey: toBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))) };
}
export async function sharedSecret(identity: Identity, peer: string): Promise<ArrayBuffer> {
  const own = await crypto.subtle.importKey('jwk', identity.privateKey, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const other = await crypto.subtle.importKey('raw', fromBase64(peer), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  return crypto.subtle.deriveBits({ name: 'ECDH', public: other }, own, 256);
}
export async function safetyNumber(identity: Identity, peer: string, id: string): Promise<string> {
  const bits = new Uint8Array(await sharedSecret(identity, peer));
  const context = utf8.encode(`genie3d-v2:sas:${id}`);
  const input = new Uint8Array(bits.length + context.length); input.set(bits); input.set(context, bits.length);
  const digest = new DataView(await crypto.subtle.digest('SHA-256', input));
  return String(digest.getUint32(0) % 1000000).padStart(6, '0');
}
async function key(identity: Identity, peer: string, id: string, direction: string) {
  const material = await crypto.subtle.importKey('raw', await sharedSecret(identity, peer), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: utf8.encode(id), info: utf8.encode(`genie3d-v2:${direction}`) }, material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function encrypt(identity: Identity, peer: string, device: string, message: string, direction: string, data: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = utf8.encode(`genie3d-v2:${device}:${message}:${direction}`);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, await key(identity, peer, device, direction), utf8.encode(JSON.stringify(data))));
  const packed = new Uint8Array(12 + ciphertext.length); packed.set(iv); packed.set(ciphertext, 12);
  return toBase64(packed);
}
export async function decrypt(identity: Identity, peer: string, device: string, message: string, direction: string, payload: string): Promise<any> {
  const packed = fromBase64(payload);
  if (packed.length < 28) throw new Error('Invalid encrypted message.');
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packed.slice(0, 12), additionalData: utf8.encode(`genie3d-v2:${device}:${message}:${direction}`) },
    await key(identity, peer, device, direction), packed.slice(12));
  return JSON.parse(new TextDecoder().decode(plaintext));
}
export async function requestPairing(service: string, code: string, name: string, onNumber: (number: string) => void, signal?: AbortSignal, known?: KnownDirectComputer): Promise<RemoteDevice> {
  if (code.startsWith('https://')) {
    try {
      const fields = new URLSearchParams(new URL(code).hash.slice(1));
      if (fields.get('code') && !fields.has('address')) {
        return requestPeerPairing(fields.get('code')!, name, onNumber, signal);
      }
    } catch {}
  }
  if (service === PEER_SERVICE) {
    let rawCode = code;
    if (code.startsWith('https://')) {
      try { rawCode = new URLSearchParams(new URL(code).hash.slice(1)).get('code') || code; } catch {}
    }
    return requestPeerPairing(rawCode, name, onNumber, signal);
  }
  if (!service || service.startsWith(DIRECT_PREFIX)) return requestDirectPairing(code, service ? directAddress(service) : '', name, onNumber, signal, known);
  service = serviceUrl(service);
  const identity = await createIdentity();
  const request = await api<{ requestId: string; deviceToken: string; desktopPublicKey: string; expiresAt: number }>(service, '/v2/requests', '', { code, deviceName: name, publicKey: identity.publicKey });
  onNumber(await safetyNumber(identity, request.desktopPublicKey, request.requestId));
  try {
  while (Date.now() < request.expiresAt) {
    signal?.throwIfAborted();
    const state = await api<{ status: string }>(service, `/v2/requests/${request.requestId}`, request.deviceToken);
    signal?.throwIfAborted();
    if (state.status === 'approved') return { service, deviceId: request.requestId, deviceToken: request.deviceToken, identity, desktopPublicKey: request.desktopPublicKey, name };
    if (state.status !== 'pending') throw new Error('Desktop declined pairing.');
    await sleep(1500);
  }
  throw new Error('Pairing code expired. Try again.');
  } catch (error) {
    if (signal?.aborted) await api(service, `/v2/requests/${request.requestId}`, request.deviceToken, undefined, 'DELETE').catch(() => {});
    throw error;
  }
}

// ── WebRTC DataChannel P2P Session Management ──────────────────────
interface WebRTCSession {
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  route: ConnectionRoute;
  connecting?: Promise<RTCDataChannel | null>;
  disconnectTimer?: ReturnType<typeof setTimeout>;
  pending: Map<string, { resolve: (res: any) => void; reject: (err: any) => void; timer: ReturnType<typeof setTimeout> }>;
}
interface PooledDiscoveryRoom {
  key: string;
  deviceId: string;
  room: DiscoveryRoom | null;
  opening: Promise<DiscoveryRoom> | null;
  waiters: Map<string, (message: Introduction) => void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}
const nextConnectionAttempt = new Map<string, number>();
const failureCounts = new Map<string, number>();
const activeSessions = new Map<string, WebRTCSession>();
const pooledRooms = new Map<string, PooledDiscoveryRoom>();
const tunnelRetainCounts = new Map<string, number>();
const directVerified = new Set<string>();
const pushListeners = new Set<(deviceId: string, topic: string, data: any) => void>();
export function onPushEvent(listener: (deviceId: string, topic: string, data: any) => void): () => void {
  pushListeners.add(listener);
  return () => { pushListeners.delete(listener); };
}
class RemoteCommandError extends Error {}

let boundOnline = false;
let boundConnection = false;
function handleNetworkChange(): void {
  nextConnectionAttempt.clear();
  failureCounts.clear();
  for (const [deviceId, session] of [...activeSessions.entries()]) {
    const ice = session.pc.iceConnectionState;
    const conn = session.pc.connectionState;
    if (ice === 'disconnected' || ice === 'failed' || conn === 'disconnected' || conn === 'failed') {
      closePeerSession(deviceId);
    }
  }
}
function ensureNetworkListeners(): void {
  if (!boundOnline && typeof globalThis.addEventListener === 'function') {
    boundOnline = true;
    try { globalThis.addEventListener('online', handleNetworkChange); } catch {}
  }
  const nav = typeof navigator !== 'undefined' ? (navigator as any) : undefined;
  if (!boundConnection && nav?.connection && typeof nav.connection.addEventListener === 'function') {
    boundConnection = true;
    try { nav.connection.addEventListener('change', handleNetworkChange); } catch {}
  }
}
ensureNetworkListeners();

function closePooledRoom(deviceId: string, expected?: PooledDiscoveryRoom): void {
  const entry = pooledRooms.get(deviceId);
  if (!entry || (expected && entry !== expected)) return;
  entry.closed = true;
  clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
  pooledRooms.delete(deviceId);
  entry.waiters.clear();
  entry.room?.close();
  entry.room = null;
}

function retainPeerTunnel(device: RemoteDevice): () => void {
  if (device.service !== PEER_SERVICE) return () => {};
  tunnelRetainCounts.set(device.deviceId, (tunnelRetainCounts.get(device.deviceId) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (tunnelRetainCounts.get(device.deviceId) || 1) - 1;
    if (next <= 0) {
      tunnelRetainCounts.delete(device.deviceId);
      const entry = pooledRooms.get(device.deviceId);
      if (entry && entry.waiters.size === 0) closePooledRoom(device.deviceId, entry);
    } else {
      tunnelRetainCounts.set(device.deviceId, next);
    }
  };
}

async function acquirePooledRoom(device: RemoteDevice, secret: Uint8Array<ArrayBuffer>): Promise<{ entry: PooledDiscoveryRoom; room: DiscoveryRoom }> {
  const key = `${device.deviceId}:${device.desktopPublicKey}`;
  let entry = pooledRooms.get(device.deviceId);
  if (entry && entry.key !== key) {
    closePooledRoom(device.deviceId, entry);
    entry = undefined;
  }
  if (!entry) {
    const newEntry: PooledDiscoveryRoom = {
      key,
      deviceId: device.deviceId,
      room: null,
      opening: null,
      waiters: new Map(),
      closed: false,
    };
    pooledRooms.set(device.deviceId, newEntry);
    newEntry.opening = DiscoveryRoom.open(secret, `device:${device.deviceId}`, message => {
      const handler = newEntry.waiters.get(message.id);
      if (handler) handler(message);
    }).then(opened => {
      if (newEntry.closed || pooledRooms.get(device.deviceId) !== newEntry) {
        opened.close();
        throw new Error('Discovery tunnel closed.');
      }
      newEntry.room = opened;
      return opened;
    }).catch(error => {
      if (pooledRooms.get(device.deviceId) === newEntry) {
        closePooledRoom(device.deviceId, newEntry);
      }
      throw error;
    });
    entry = newEntry;
  }
  clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
  const room = entry.room || await entry.opening!;
  if (entry.closed || pooledRooms.get(device.deviceId) !== entry) {
    throw new Error('Discovery tunnel closed.');
  }
  return { entry, room };
}

function releaseRoomWaiter(deviceId: string, entry: PooledDiscoveryRoom | undefined, msgId: string): void {
  if (!entry) return;
  entry.waiters.delete(msgId);
  if (entry.closed || pooledRooms.get(deviceId) !== entry) return;
  if (entry.waiters.size === 0) {
    const retained = (tunnelRetainCounts.get(deviceId) || 0) > 0;
    if (!retained) {
      closePooledRoom(deviceId, entry);
    } else {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = setTimeout(() => {
        if (entry.waiters.size === 0) closePooledRoom(deviceId, entry);
      }, 25000);
      (entry.idleTimer as any).unref?.();
    }
  }
}

export function getDeviceRoute(deviceId: string): ConnectionRoute {
  return directVerified.has(deviceId) ? 'direct_https' : activeSessions.get(deviceId)?.route || 'signaling_only';
}

export function closePeerSession(deviceId: string): void {
  directVerified.delete(deviceId);
  nextConnectionAttempt.delete(deviceId);
  failureCounts.delete(deviceId);
  if ((tunnelRetainCounts.get(deviceId) || 0) === 0) {
    closePooledRoom(deviceId);
  }
  const session = activeSessions.get(deviceId);
  if (session) {
    activeSessions.delete(deviceId);
    if (session.disconnectTimer) { clearTimeout(session.disconnectTimer); delete session.disconnectTimer; }
    session.pc.oniceconnectionstatechange = null;
    session.pc.onconnectionstatechange = null;
    if (session.dc) { session.dc.onclose = null; session.dc.onerror = null; session.dc.onmessage = null; }
    for (const [, p] of session.pending) { clearTimeout(p.timer); p.reject(new Error('Session closed.')); }
    session.pending.clear();
    try { session.dc?.close(); } catch {}
    try { session.pc.close(); } catch {}
  }
}

async function inspectRoute(pc: RTCPeerConnection, dc?: RTCDataChannel | null): Promise<ConnectionRoute> {
  let sawRelay = false;
  try {
    const stats = await pc.getStats();
    let selectedPair: any = null;
    stats.forEach(report => {
      if (report.type === 'transport' && report.selectedCandidatePairId) {
        const pair = stats.get(report.selectedCandidatePairId);
        if (pair) selectedPair = pair;
      } else if (report.type === 'candidate-pair' && report.state === 'succeeded' && (report.nominated || report.writable)) {
        if (!selectedPair || report.nominated) selectedPair = report;
      }
    });
    if (selectedPair) {
      const local = stats.get(selectedPair.localCandidateId);
      const remote = stats.get(selectedPair.remoteCandidateId);
      const lType = local?.candidateType || selectedPair.localCandidateType;
      const rType = remote?.candidateType || selectedPair.remoteCandidateType;
      if (lType === 'relay' || rType === 'relay') {
        sawRelay = true;
        return 'relayed';
      }
      // Candidate types prove a direct route, not that both devices share Wi-Fi.
      return 'direct_p2p';
    }
  } catch {}
  if (dc?.readyState === 'open' && !sawRelay) return 'direct_p2p';
  return 'signaling_only';
}

function waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
  return new Promise<void>((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    let settled = false;
    let maxTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let sawSrflx = false;
    let sawCandidate = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(maxTimer);
      clearTimeout(settleTimer);
      pc.removeEventListener('icegatheringstatechange', onState);
      pc.removeEventListener('icecandidate', onCandidate);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === 'complete') settle();
    };
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      const cand = event?.candidate;
      if (!cand) {
        settle();
        return;
      }
      const candStr = typeof cand.candidate === 'string' ? cand.candidate : '';
      const isSrflx = cand.type === 'srflx' || candStr.includes(' typ srflx');
      if (isSrflx && !sawSrflx) {
        sawSrflx = true;
        clearTimeout(settleTimer);
        settleTimer = setTimeout(settle, 400);
        (settleTimer as any).unref?.();
      } else if (!sawCandidate && !sawSrflx) {
        sawCandidate = true;
        settleTimer = setTimeout(settle, 2000);
        (settleTimer as any).unref?.();
      }
    };
    pc.addEventListener('icegatheringstatechange', onState);
    pc.addEventListener('icecandidate', onCandidate);
    maxTimer = setTimeout(settle, 6000);
    (maxTimer as any).unref?.();
  });
}

export async function connectDataChannel(device: RemoteDevice, timeoutMs = 12000): Promise<RTCDataChannel | null> {
  ensureNetworkListeners();
  if (device.service.startsWith(DIRECT_PREFIX)) return null;
  if (typeof RTCPeerConnection === 'undefined') return null;
  const existing = activeSessions.get(device.deviceId);
  if (existing?.dc && existing.dc.readyState === 'open') return existing.dc;
  if (existing?.connecting) return existing.connecting;
  if ((nextConnectionAttempt.get(device.deviceId) || 0) > Date.now()) return null;

  let owned: WebRTCSession | undefined;
  const promise = (async () => {
    try {
      const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
      const dc = pc.createDataChannel('genie3d-v2', { ordered: true });
      const session: WebRTCSession = { pc, dc, route: 'signaling_only', pending: new Map() };
      owned = session;
      activeSessions.set(device.deviceId, session);

      const checkPcState = () => {
        if (activeSessions.get(device.deviceId) !== session) return;
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState;
        if (ice === 'failed' || ice === 'closed' || conn === 'failed' || conn === 'closed') {
          if (session.disconnectTimer) { clearTimeout(session.disconnectTimer); delete session.disconnectTimer; }
          closePeerSession(device.deviceId);
          return;
        }
        if (ice === 'disconnected' || conn === 'disconnected') {
          if (!session.disconnectTimer) {
            session.disconnectTimer = setTimeout(() => {
              delete session.disconnectTimer;
              if (activeSessions.get(device.deviceId) !== session) return;
              if (pc.iceConnectionState === 'disconnected' || pc.connectionState === 'disconnected') {
                closePeerSession(device.deviceId);
              }
            }, 3500);
            (session.disconnectTimer as any).unref?.();
          }
        } else if (session.disconnectTimer) {
          clearTimeout(session.disconnectTimer);
          delete session.disconnectTimer;
        }
      };
      pc.oniceconnectionstatechange = checkPcState;
      pc.onconnectionstatechange = checkPcState;

      dc.onmessage = async (event) => {
        try {
          const parsed = JSON.parse(event.data);
          if (parsed?.push === true && typeof parsed.id === 'string' && typeof parsed.topic === 'string' && typeof parsed.payload === 'string') {
            const decrypted = await decrypt(device.identity, device.desktopPublicKey, device.deviceId, parsed.id, 'push', parsed.payload);
            for (const listener of pushListeners) {
              try { listener(device.deviceId, parsed.topic, decrypted); } catch {}
            }
            return;
          }
          const { id, payload } = parsed;
          const waiter = session.pending.get(id);
          if (waiter) {
            const decrypted = await decrypt(device.identity, device.desktopPublicKey, device.deviceId, id, 'response', payload);
            clearTimeout(waiter.timer);
            session.pending.delete(id);
            if (decrypted.error) waiter.reject(new RemoteCommandError(decrypted.error));
            else waiter.resolve(decrypted);
          }
        } catch (err) {
          if (activeSessions.get(device.deviceId) === session) closePeerSession(device.deviceId);
        }
      };

      dc.onclose = () => { if (activeSessions.get(device.deviceId) === session) closePeerSession(device.deviceId); };
      dc.onerror = () => { if (activeSessions.get(device.deviceId) === session) closePeerSession(device.deviceId); };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      await waitForIceGathering(pc);

      const reply = device.service === PEER_SERVICE
        ? await exchangePeerOffer(device, pc.localDescription!)
        : await remoteCommand(device, { type: 'webrtc-offer', sdp: pc.localDescription }, true);
      if (!reply || !reply.sdp) throw new Error('Desktop did not provide WebRTC answer.');

      await pc.setRemoteDescription(new RTCSessionDescription(reply.sdp));

      await new Promise<void>((resolve, reject) => {
        if (dc.readyState === 'open') return resolve();
        const onOpen = () => { clearTimeout(timer); dc.removeEventListener('open', onOpen); resolve(); };
        dc.addEventListener('open', onOpen);
        const timer = setTimeout(() => { dc.removeEventListener('open', onOpen); reject(new Error('DataChannel open timeout')); }, timeoutMs);
      });

      session.route = await inspectRoute(pc, dc);
      nextConnectionAttempt.delete(device.deviceId);
      failureCounts.delete(device.deviceId);
      return dc;
    } catch (err) {
      if (activeSessions.get(device.deviceId) === owned) closePeerSession(device.deviceId);
      const failures = (failureCounts.get(device.deviceId) || 0) + 1;
      failureCounts.set(device.deviceId, failures);
      const backoffMs = Math.min(12000, 1500 * 2 ** (failures - 1));
      nextConnectionAttempt.set(device.deviceId, Date.now() + backoffMs);
      return null;
    } finally {
      const current = activeSessions.get(device.deviceId);
      if (current === owned && current) delete current.connecting;
    }
  })();

  const session = activeSessions.get(device.deviceId);
  if (session) session.connecting = promise;
  return promise;
}

export async function remoteCommand(device: RemoteDevice, command: Record<string, unknown>, forceSignaling = false, signal?: AbortSignal): Promise<any> {
  signal?.throwIfAborted();
  if (device.service === PEER_SERVICE && (!device.identity || !device.desktopPublicKey || !device.deviceId)) {
    throw new Error('Relay discovery is disabled. Pair directly with the computer again.');
  }
  if (device.service.startsWith(DIRECT_PREFIX)) return directCommand(device, command, signal);
  const directOnly = command.directOnly === true;
  const id = crypto.randomUUID().replaceAll('-', '');

  // Fast path: WebRTC DataChannel
  if (!forceSignaling && typeof RTCPeerConnection !== 'undefined') {
    let session = activeSessions.get(device.deviceId);
    if (!session || !session.dc || session.dc.readyState !== 'open') {
      await abortable(connectDataChannel(device).catch(() => null), signal);
      session = activeSessions.get(device.deviceId);
    }
    if (session?.dc && session.dc.readyState === 'open') {
      if (directOnly && session.route !== 'direct_p2p') { session.route = await inspectRoute(session.pc, session.dc); if (session.route !== 'direct_p2p') throw new Error('A verified direct peer route is required. Reconnect before sending workspace data.'); }
      try {
        const payload = await encrypt(device.identity, device.desktopPublicKey, device.deviceId, id, 'request', { ...command, sentAt: Date.now() });
        signal?.throwIfAborted();
        return await abortable(new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            session?.pending.delete(id);
            reject(new Error('DataChannel command timeout'));
          }, 30000);
          session?.pending.set(id, { resolve, reject, timer });
          try {
            const wire = JSON.stringify({ id, payload });
            if (wire.length > Math.min(session!.pc.sctp?.maxMessageSize || 65536, 65536)) throw new Error('Channel message exceeds negotiated size.');
            session!.dc!.send(wire);
          } catch (error) { clearTimeout(timer); session?.pending.delete(id); reject(error); }
        }), signal).finally(() => { const pending = session?.pending.get(id); if (pending) { clearTimeout(pending.timer); session?.pending.delete(id); } });
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
        // An application rejection is final. Never retry generation on another transport:
        // a missing response can mean the desktop already started the job.
        if (error instanceof RemoteCommandError || command.type === 'start_generation'
          || command.type === 'workspace_action' || command.type === 'workspace_new_project') throw error;
        closePeerSession(device.deviceId);
        if (directOnly) throw error;
      }
    }
  }

  if (directOnly) throw new Error('Direct peer connection unavailable. Keep Genie3D open and reconnect; workspace data is not sent through discovery relays.');
  if (device.service === PEER_SERVICE) {
    return peerRpcCommand(device, id, command, signal);
  }

  // Reliable fallback: Encrypted HTTP Mailbox Signaling
  const path = `/v2/devices/${device.deviceId}/messages`;
  const payload = await encrypt(device.identity, device.desktopPublicKey, device.deviceId, id, 'request', { ...command, sentAt: Date.now() });
  await abortable(api(device.service, path, device.deviceToken, { id, payload }), signal);
  const deadline = Date.now() + (command.type === 'ping' ? 15000 : 90000);
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const result = await abortable(api<{ payload: string | null }>(device.service, `${path}/${id}`, device.deviceToken), signal);
    if (result.payload) {
      const reply = await decrypt(device.identity, device.desktopPublicKey, device.deviceId, id, 'response', result.payload);
      await api(device.service, `${path}/${id}`, device.deviceToken, undefined, 'DELETE');
      if (reply.error) throw new RemoteCommandError(reply.error);
      return reply;
    }
    await abortable(sleep(750), signal);
  }
  throw new Error('Desktop did not respond. Keep Genie 3D open and try again.');
}

async function peerRpcCommand(device: RemoteDevice, id: string, command: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  const payload = await encrypt(device.identity, device.desktopPublicKey, device.deviceId, id, 'request', { ...command, sentAt: Date.now() });
  const secret = new Uint8Array(await sharedSecret(device.identity, device.desktopPublicKey));
  signal?.throwIfAborted();
  let entry: PooledDiscoveryRoom | undefined;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resend: ReturnType<typeof setInterval> | undefined;
  const timeoutMs = command.type === 'ping' ? 12000 : 45000;
  try {
    const replyPayload = await abortable(new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Desktop did not respond. Keep Genie 3D open and try again.')), timeoutMs);
      void acquirePooledRoom(device, secret).then(async ({ entry: acquired, room }) => {
        if (finished || signal?.aborted) {
          releaseRoomWaiter(device.deviceId, acquired, id);
          if (signal?.aborted) closePooledRoom(device.deviceId, acquired);
          return;
        }
        entry = acquired;
        entry.waiters.set(id, message => {
          const sdpObj = message.sdp as Record<string, unknown> | undefined;
          if (message.type === 'answer' && message.id === id && sdpObj && typeof sdpObj === 'object' && typeof sdpObj.rpc === 'string') {
            resolve(sdpObj.rpc);
          }
        });
        const sendReq = () => room.send({ type: 'offer', id, sdp: { rpc: payload } }).catch(err => {
          if (err instanceof Error && /too large/i.test(err.message)) reject(err);
        });
        await sendReq();
        if (finished || signal?.aborted) return;
        resend = setInterval(() => { void sendReq(); }, 2500);
        (resend as any).unref?.();
      }).catch(reject);
    }), signal);
    const reply = await decrypt(device.identity, device.desktopPublicKey, device.deviceId, id, 'response', replyPayload);
    if (reply.error) throw new RemoteCommandError(reply.error);
    return reply;
  } finally {
    finished = true;
    clearTimeout(timer);
    clearInterval(resend);
    if (signal?.aborted) {
      closePooledRoom(device.deviceId);
    } else {
      releaseRoomWaiter(device.deviceId, entry, id);
    }
  }
}

export async function uploadRemote(device: RemoteDevice, file: File, progress?: (percent: number) => void, options: UploadOptions = {}): Promise<{ transfer: string }> {
  const { signal } = options;
  signal?.throwIfAborted();
  if (!file.size || file.size > MAX_IMAGE || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error('Choose a PNG, JPEG or WebP image up to 32 MiB.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const digest = toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  const transfer = options.transferId || crypto.randomUUID();
  const releaseTunnel = retainPeerTunnel(device);

  // Pre-connect direct WebRTC DataChannel if in browser environment
  if (typeof RTCPeerConnection !== 'undefined') {
    await abortable(connectDataChannel(device).catch(() => null), signal);
  }
  const uploadMetadata = sanitizeUploadMetadata(options);
  const begin = () => remoteCommand(device, { type: 'begin', directOnly: options.directOnly === true, transfer, name: file.name, mime: file.type, size: bytes.length, digest, ...uploadMetadata }, false, signal);
  let begun = false, committing = false;
  try {
    begun = true; // A lost begin response may still have allocated a receiver buffer.
    const beginRes = await begin();
    let offset = Number.isInteger(beginRes?.offset) && beginRes.offset >= 0 && beginRes.offset <= bytes.length ? beginRes.offset : 0;
    if (offset > 0) progress?.(Math.round(offset / bytes.length * 95));
    let lastActivity = Date.now();
    const retryDelays = [400, 1000, 2000];
    while (offset < bytes.length) {
      await abortable(options.waitUntilReady?.() || Promise.resolve(), signal);
      signal?.throwIfAborted();
      // Long pauses/suspension outlive the receiver's idle lease. Restart uncommitted data safely.
      if (Date.now() - lastActivity > 150000) {
        const restarted = await begin();
        offset = Number.isInteger(restarted?.offset) && restarted.offset >= 0 && restarted.offset <= bytes.length ? restarted.offset : 0;
        progress?.(Math.round(offset / bytes.length * 95));
        lastActivity = Date.now();
        if (offset >= bytes.length) break;
      }
      let sent = false;
      let lastError: unknown;
      for (let attempt = 0; attempt < 4; attempt++) {
        const dcOpen = activeSessions.get(device.deviceId)?.dc?.readyState === 'open';
        const chunkSize = dcOpen ? CHUNK_SIZE : device.service === PEER_SERVICE ? 12 * 1024 : 256 * 1024;
        if (!dcOpen && device.service === PEER_SERVICE && typeof RTCPeerConnection !== 'undefined' && (nextConnectionAttempt.get(device.deviceId) || 0) <= Date.now()) {
          void connectDataChannel(device, 6000).catch(() => null);
        }
        const slice = bytes.subarray(offset, offset + chunkSize);
        const attemptedOffset = offset;
        try {
          const res = await remoteCommand(device, { type: 'chunk', directOnly: options.directOnly === true, transfer, offset: attemptedOffset, bytes: toBase64(slice) }, false, signal);
          offset = Number.isInteger(res?.offset) && res.offset > attemptedOffset && res.offset <= bytes.length
            ? res.offset
            : Math.min(attemptedOffset + slice.length, bytes.length);
          progress?.(Math.round(offset / bytes.length * 95));
          lastActivity = Date.now();
          sent = true;
          break;
        } catch (error) {
          lastError = error;
          if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
          if (error instanceof RemoteCommandError && error.message !== 'Transfer expired. Send the photo again.') throw error;
          if (attempt >= 3) break;
          closePeerSession(device.deviceId);
          await abortable(sleep(retryDelays[attempt]), signal);
          if (typeof RTCPeerConnection !== 'undefined') {
            await abortable(connectDataChannel(device, 5000).catch(() => null), signal);
          }
          const resumed = await begin();
          const resumedOffset = Number.isInteger(resumed?.offset) && resumed.offset >= 0 && resumed.offset <= bytes.length ? resumed.offset : attemptedOffset;
          lastActivity = Date.now();
          if (resumedOffset > attemptedOffset) {
            offset = resumedOffset;
            progress?.(Math.round(offset / bytes.length * 95));
            sent = true;
            break;
          }
          offset = resumedOffset;
        }
      }
      if (!sent) throw lastError;
    }
    signal?.throwIfAborted();
    options.onCommit?.(); committing = true;
    // Receipt commits intake. Cancellation cannot retract a photo once finish was sent.
    let receipt: any;
    const finishDelays = [400, 1000];
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        receipt = await remoteCommand(device, { type: 'finish', directOnly: options.directOnly === true, transfer });
        break;
      } catch (error) {
        if (error instanceof Error && /already submitted/i.test(error.message)) {
          receipt = { stored: true, transfer };
          break;
        }
        if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
        if (error instanceof RemoteCommandError) throw error;
        if (attempt >= 2) throw error;
        closePeerSession(device.deviceId);
        await sleep(finishDelays[attempt]);
      }
    }
    if (!receipt?.stored || receipt.transfer !== transfer) throw new Error('Desktop did not confirm this photo.');
    progress?.(100);
    return { transfer };
  } catch (error) {
    if (signal?.aborted) {
      releaseTunnel();
      closePooledRoom(device.deviceId);
    }
    if (begun && !committing && (signal?.aborted || !options.transferId)) {
      const open = activeSessions.get(device.deviceId)?.dc?.readyState === 'open';
      await remoteCommand(device, { type: 'cancel_transfer', directOnly: options.directOnly === true, transfer }, !open, AbortSignal.timeout(2000)).catch(() => {});
    }
    if (signal?.aborted) {
      closePooledRoom(device.deviceId);
    }
    throw error;
  } finally {
    releaseTunnel();
  }
}


export async function requestPeerPairing(code: string, name: string, onNumber: (value: string) => void, signal?: AbortSignal): Promise<RemoteDevice> {
  const identity = await createIdentity(), id = crypto.randomUUID();
  let room: DiscoveryRoom | undefined;
  let expectedKey = '';
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resend: ReturnType<typeof setInterval> | undefined;
  let rejectPair: (error: Error) => void = () => {};
  const cancelled = () => rejectPair(new DOMException('Pairing canceled.', 'AbortError'));
  try {
    const secret = await codeSecret(code);
    const result = new Promise<RemoteDevice>((resolve, reject) => {
      rejectPair = reject;
      timer = setTimeout(() => reject(new Error('Pairing timed out. Check the desktop code and try again.')), 120000);
      signal?.addEventListener('abort', cancelled, { once: true });
      if (signal?.aborted) cancelled();
      void DiscoveryRoom.open(secret, 'pairing', message => {
        if (finished || message.id !== id) return;
        if (message.type === 'challenge' && typeof message.publicKey === 'string') {
          if (expectedKey && expectedKey !== message.publicKey) return;
          expectedKey = message.publicKey;
          void safetyNumber(identity, expectedKey, id).then(onNumber).catch(reject);
        }
        if (message.type === 'decision') {
          if (message.approved !== true) { reject(new Error('Desktop declined pairing or the code expired.')); return; }
          if (!expectedKey || message.publicKey !== expectedKey) return;
          resolve({ service: PEER_SERVICE, deviceId: id, deviceToken: '', identity, desktopPublicKey: expectedKey, name: 'Genie3D Desktop' });
        }
      }).then(async opened => {
        if (finished || signal?.aborted) { opened.close(); return; }
        room = opened;
        const hello = () => room?.send({ type: 'hello', id, publicKey: identity.publicKey, name: name.slice(0, 64) }).catch(() => {});
        await hello(); resend = setInterval(() => { void hello(); }, 2500);
      }).catch(reject);
    });
    return await result;
  } finally { finished = true; clearTimeout(timer); clearInterval(resend); room?.close(); signal?.removeEventListener('abort', cancelled); }
}

async function exchangePeerOffer(device: RemoteDevice, sdp: RTCSessionDescription): Promise<{ sdp: RTCSessionDescriptionInit }> {
  const secret = new Uint8Array(await sharedSecret(device.identity, device.desktopPublicKey));
  let entry: PooledDiscoveryRoom | undefined;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resend: ReturnType<typeof setInterval> | undefined;
  const id = crypto.randomUUID();
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Desktop is offline or connection setup is blocked.')), 25000);
      void acquirePooledRoom(device, secret).then(async ({ entry: acquired, room }) => {
        if (finished) {
          releaseRoomWaiter(device.deviceId, acquired, id);
          return;
        }
        entry = acquired;
        entry.waiters.set(id, message => {
          if (message.type === 'answer' && message.id === id && message.sdp && typeof message.sdp === 'object' && !('rpc' in (message.sdp as any))) {
            resolve({ sdp: message.sdp as RTCSessionDescriptionInit });
          }
        });
        const offer = () => room.send({ type: 'offer', id, sdp: sdp.toJSON() }).catch(() => {});
        await offer();
        if (finished) return;
        resend = setInterval(() => { void offer(); }, 2500);
        (resend as any).unref?.();
      }).catch(reject);
    });
  } finally {
    finished = true;
    clearTimeout(timer);
    clearInterval(resend);
    releaseRoomWaiter(device.deviceId, entry, id);
  }
}


async function directRpc(service: string, body: unknown, signal?: AbortSignal, tlsPin?: string): Promise<any> {
  if (tlsPin) {
    if (!/^[a-f0-9]{64}$/.test(tlsPin)) throw new Error('Invalid saved certificate pin. Scan a new QR.');
    const native = (globalThis as typeof globalThis & { genieNativeHttps?: (url: string, pin: string, body: unknown, signal?: AbortSignal) => Promise<any> }).genieNativeHttps;
    if (!native) throw new Error('Open this invitation in the installed Companion app. This private connection requires native certificate verification.');
    signal?.throwIfAborted();
    return native(`${directAddress(service)}/companion/v1`, tlsPin, body, signal);
  }
  // AbortSignal.any is unavailable on some supported iOS17 versions.
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  const timeout = setTimeout(() => controller.abort(), 45000);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    let response: Response;
    try { response = await fetch(`${directAddress(service)}/companion/v1`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    }); } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error('Cannot reach the computer directly. Check its HTTPS address, certificate and network access. No relay was used.');
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Computer is unavailable. Check its address and direct connection.');
    return data;
  } finally { clearTimeout(timeout); signal?.removeEventListener('abort', cancel); }
}

async function requestDirectPairing(input: string, address: string, name: string, onNumber: (number: string) => void, signal?: AbortSignal, known?: KnownDirectComputer): Promise<RemoteDevice> {
  signal?.throwIfAborted();
  const invitation = directInvitation(input, address, known), identity = await createIdentity();
  const request = await directRpc(invitation.service, { op: 'pair', code: invitation.code, name: name.slice(0, 64), publicKey: identity.publicKey }, signal, invitation.tlsPin);
  if (typeof request.requestId !== 'string' || typeof request.token !== 'string' || typeof request.publicKey !== 'string'
    || !Number.isFinite(request.expiresAt) || request.expiresAt > Date.now() + 300000) throw new Error('Invalid desktop invitation.');
  try {
    if (invitation.publicKey && invitation.publicKey !== request.publicKey) throw new Error('Desktop identity does not match the scanned QR.');
    onNumber(await safetyNumber(identity, request.publicKey, request.requestId));
    while (Date.now() < request.expiresAt) {
      signal?.throwIfAborted();
      const state = await directRpc(invitation.service, { op: 'status', id: request.requestId, token: request.token }, signal, invitation.tlsPin);
      if (state.status === 'approved') {
        const device = { service: invitation.service, deviceId: request.requestId, deviceToken: '', identity, desktopPublicKey: request.publicKey, name: 'Genie3D Desktop', ...(invitation.tlsPin ? { tlsPin: invitation.tlsPin } : {}) };
        // Approval/presence alone cannot prove the encrypted session works.
        const verified = await directCommand(device, { type: 'ping' });
        if (!verified?.connected) throw new Error('Desktop could not verify the encrypted session.');
        return device;
      }
      if (state.status !== 'pending') throw new Error('Desktop declined pairing.');
      await sleep(1000);
    }
    throw new Error('Pairing expired. Scan a new QR.');
  } catch (error) {
    await directRpc(invitation.service, { op: 'cancel', id: request.requestId, token: request.token }, AbortSignal.timeout(2000), invitation.tlsPin).catch(() => {});
    throw error;
  }
}
async function directCommand(device: RemoteDevice, command: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  const id = crypto.randomUUID().replaceAll('-', '');
  const payload = await encrypt(device.identity, device.desktopPublicKey, device.deviceId, id, 'request', { ...command, sentAt: Date.now() });
  let result;
  try { result = await directRpc(device.service, { op: 'command', device: device.deviceId, id, payload }, signal, device.tlsPin); }
  catch (error) { directVerified.delete(device.deviceId); throw error; }
  const reply = await decrypt(device.identity, device.desktopPublicKey, device.deviceId, id, 'response', result.payload);
  if (reply.error) throw new RemoteCommandError(reply.error);
  if (reply.connected === true) directVerified.add(device.deviceId);
  return reply;
}
