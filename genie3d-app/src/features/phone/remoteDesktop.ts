import { api, createIdentity, decrypt, encrypt, fromBase64, MAX_IMAGE, safetyNumber, toBase64, DEFAULT_ICE_SERVERS } from './remoteClient.ts';
import type { Identity, UploadImageMetadata } from './remoteClient.ts';

export interface DesktopTrust {
  service: string; desktopId: string; desktopToken: string; identity: Identity;
  devices: Record<string, { name: string; publicKey: string }>;
  recentTransfers?: Record<string, number>;
  revocations?: string[];
}
export interface PairRequest { id: string; name: string; publicKey: string; number: string; expiresAt: number }
type Transfer = { id: string; name: string; mime: string; size: number; digest: string; data: Uint8Array<ArrayBuffer>; offset: number; seen: number; metadata?: UploadImageMetadata };

function parseBeginUploadMetadata(value: any): UploadImageMetadata | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const meta: UploadImageMetadata = {};
  let hasField = false;
  if (value.uploadMode === 'compressed' || value.uploadMode === 'original') {
    meta.uploadMode = value.uploadMode;
    hasField = true;
  }
  for (const key of ['originalWidth', 'originalHeight', 'originalBytes', 'encodedWidth', 'encodedHeight', 'encodedBytes'] as const) {
    const num = value[key];
    if (typeof num === 'number' && Number.isSafeInteger(num) && num >= 0) {
      meta[key] = num;
      hasField = true;
    }
  }
  if (typeof value.exifBaked === 'boolean') {
    meta.exifBaked = value.exifBaked;
    hasField = true;
  }
  return hasField ? meta : undefined;
}

// One allocation per active phone, 32 MiB TOTAL across phones, three-minute idle expiry.
// The polling owner stays alive independently of the QR dialog; dispose on app unmount.
export class RemoteDesktop {
  trust: DesktopTrust;
  protected stopped = false;
  private workspaceHandler?: (device: string, command: any, direct?: boolean) => Promise<unknown>;
  setWorkspaceHandler(handler: (device: string, command: any, direct?: boolean) => Promise<unknown>) { this.workspaceHandler = handler; }
  private telemetryProvider?: (device: string) => unknown;
  setTelemetryProvider(provider: (device: string) => unknown) { this.telemetryProvider = provider; }
  async pushEvent(device: string, topic: string, data: unknown): Promise<boolean> {
    const peer = this.trust.devices[device];
    const conn = this.peerConnections.get(device);
    if (!peer || this.stopped || !conn?.dc || conn.dc.readyState !== 'open') return false;
    if (conn.dc.bufferedAmount > 65536) return false;
    const id = crypto.randomUUID().replaceAll('-', '');
    try {
      const payload = await encrypt(this.trust.identity, peer.publicKey, device, id, 'push', data);
      if (conn.dc.readyState !== 'open') return false;
      conn.dc.send(JSON.stringify({ push: true, id, topic, payload }));
      return true;
    } catch {
      return false;
    }
  }
  private running = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private transfers = new Map<string, Transfer>();
  private chunkReplyKeys = new Map<string, string[]>();
  private replies = new Map<string, { payload: string; expires: number }>();
  private decisions = new Set<string>();
  private peerConnections = new Map<string, { pc: RTCPeerConnection; dc: RTCDataChannel | null }>();
  protected save: (value: DesktopTrust) => Promise<void>;
  private onFile: (file: File, device: string, transfer: string, metadata?: UploadImageMetadata) => Promise<void>;
  private handling = new Map<string, Promise<string>>();
  protected onRequests: (requests: PairRequest[]) => void;
  protected onError: (error: string) => void;
  private onStartGeneration?: (params: any, device: string) => Promise<any>;
  private onJobStatus?: (jobId: string, device: string) => Promise<any>;

  constructor(trust: DesktopTrust, save: (value: DesktopTrust) => Promise<void>,
    onFile: (file: File, device: string, transfer: string, metadata?: UploadImageMetadata) => Promise<void>, onRequests: (requests: PairRequest[]) => void,
    onError: (error: string) => void, onStartGeneration?: (params: any, device: string) => Promise<any>,
    onJobStatus?: (jobId: string, device: string) => Promise<any>) {
    this.trust = trust; this.save = save; this.onFile = onFile; this.onRequests = onRequests; this.onError = onError;
    this.onStartGeneration = onStartGeneration; this.onJobStatus = onJobStatus;
  }
  static async register(service: string): Promise<DesktopTrust> {
    const data = await api<{ desktopId: string; desktopToken: string }>(service, '/v2/desktops', '', {});
    return { service, ...data, identity: await createIdentity(), devices: {} };
  }
  private path(suffix: string) { return `/v2/desktops/${this.trust.desktopId}${suffix}`; }
  private request<T = any>(suffix: string, body?: unknown, method?: string): Promise<T> {
    return api<T>(this.trust.service, this.path(suffix), this.trust.desktopToken, body, method);
  }
  code(): Promise<{ code: string; expiresAt: number }> { return this.request('/codes', { publicKey: this.trust.identity.publicKey }); }
  async decide(request: PairRequest, approved: boolean): Promise<void> {
    if (this.decisions.has(request.id)) return;
    this.decisions.add(request.id);
    try {
      if (approved) {
        // Pin the locally inspected key before service approval. Never auto-import server trust.
        this.trust.devices[request.id] = { name: request.name, publicKey: request.publicKey };
        await this.save(this.trust);
      }
      await this.request(`/requests/${request.id}/decision`, { approved });
    } catch (error) {
      // An interrupted approval response may already have committed on the service.
      // Keep the pinned key on ambiguous network errors; a retry is idempotent.
      if (approved && error && typeof error === 'object' && 'status' in error && [401, 403, 404, 409].includes(Number(error.status))) {
        delete this.trust.devices[request.id]; await this.save(this.trust);
      }
      throw error;
    } finally { this.decisions.delete(request.id); }
  }
  protected onPeerChannelState(_device: string, _open: boolean): void {}
  protected dropDeviceRuntime(id: string): void {
    this.transfers.delete(id);
    const existingPeer = this.peerConnections.get(id);
    if (existingPeer) {
      this.peerConnections.delete(id);
      if (existingPeer.dc) {
        existingPeer.dc.onopen = null;
        existingPeer.dc.onclose = null;
        existingPeer.dc.onerror = null;
        existingPeer.dc.onmessage = null;
        try { existingPeer.dc.close(); } catch {}
      }
      existingPeer.pc.oniceconnectionstatechange = null;
      existingPeer.pc.onconnectionstatechange = null;
      existingPeer.pc.ondatachannel = null;
      try { existingPeer.pc.close(); } catch {}
    }
  }
  async revoke(id: string): Promise<void> {
    // Stop trusting locally even if the service is unavailable. Retry remote deletion later.
    delete this.trust.devices[id];
    this.dropDeviceRuntime(id);
    if ((this.trust.service.startsWith('peer:') || this.trust.service.startsWith('direct:'))) { await this.save(this.trust); return; }
    this.trust.revocations = [...new Set([...(this.trust.revocations || []), id])];
    await this.save(this.trust);
    await this.request(`/devices/${id}`, undefined, 'DELETE');
    this.trust.revocations = this.trust.revocations.filter(value => value !== id);
    await this.save(this.trust);
  }
  start(): void { this.stopped = false; void this.poll(); }
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.transfers.clear();
    this.replies.clear(); this.chunkReplyKeys.clear();
    for (const [, peer] of this.peerConnections) { peer.dc?.close(); peer.pc.close(); }
    this.peerConnections.clear();
  }
  protected async command(device: string, value: any, direct = false): Promise<unknown> {
    if (!value || typeof value !== 'object') throw new Error('Invalid transfer message.');
    const at = Date.now();
    if (!Number.isFinite(value.sentAt) || Math.abs(at - value.sentAt) > 120000) throw new Error('Transfer message expired. Check both device clocks and try again.');
    for (const [id, transfer] of this.transfers) if (at - transfer.seen > 180000) this.transfers.delete(id);
    if (value.directOnly === true && !direct) throw new Error('A direct peer connection is required.');
    if (String(value.type).startsWith('workspace_')) {
      if (!this.workspaceHandler) throw new Error('Workspace control is unavailable in this desktop build.');
      return this.workspaceHandler(device, value, direct);
    }
    if (value.type === 'ping') {
      const telemetry = this.telemetryProvider?.(device);
      return telemetry ? { connected: true, telemetry } : { connected: true };
    }

    // WebRTC DataChannel connection negotiation
    if (this.trust.service.startsWith('direct:') && value.type === 'webrtc-offer') throw new Error('Direct HTTPS mode does not use discovery or ICE servers.');
    if (value.type === 'webrtc-offer' && value.sdp && typeof RTCPeerConnection !== 'undefined') {
      let activeDc: RTCDataChannel | null = null;
      let cleaned = false;
      const old = this.peerConnections.get(device);
      old?.dc?.close(); old?.pc.close();
      const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (this.peerConnections.get(device)?.pc === pc) {
          this.peerConnections.delete(device);
          this.onPeerChannelState(device, false);
        }
        if (activeDc) {
          activeDc.onopen = null;
          activeDc.onclose = null;
          activeDc.onerror = null;
          activeDc.onmessage = null;
          try { activeDc.close(); } catch {}
        }
        pc.oniceconnectionstatechange = null;
        pc.onconnectionstatechange = null;
        pc.ondatachannel = null;
        try { pc.close(); } catch {}
      };
      try {
        this.peerConnections.set(device, { pc, dc: null });
        pc.oniceconnectionstatechange = () => {
          if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') cleanup();
        };
        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed' || pc.connectionState === 'closed') cleanup();
        };
        pc.ondatachannel = (e) => {
          const dc = e.channel;
          if (cleaned || this.stopped || !this.trust.devices[device] || this.peerConnections.get(device)?.pc !== pc) {
            try { dc.close(); } catch {}
            return;
          }
          activeDc = dc;
          this.peerConnections.set(device, { pc, dc });
          const notifyOpen = () => {
            if (!cleaned && !this.stopped && this.trust.devices[device] && this.peerConnections.get(device)?.pc === pc) {
              this.onPeerChannelState(device, true);
            }
          };
          dc.onopen = notifyOpen;
          if (dc.readyState === 'open') notifyOpen();
          dc.onclose = cleanup;
          dc.onerror = cleanup;
          let tail = Promise.resolve();
          dc.onmessage = (evt) => {
            tail = tail.then(async () => {
              if (typeof evt.data !== 'string' || evt.data.length > 65536) throw new Error('Invalid channel message size.');
              const { id, payload } = JSON.parse(evt.data);
              const reply = await this.handle(device, id, payload, true);
              if (dc.readyState === 'open') dc.send(JSON.stringify({ id, payload: reply }));
            }).catch(() => { cleanup(); });
          };
        };
        await pc.setRemoteDescription(new RTCSessionDescription(value.sdp));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await new Promise<void>((resolve) => {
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
        return { type: 'webrtc-answer', sdp: pc.localDescription };
      } catch (err) {
        cleanup();
        return { error: 'WebRTC answer failed: ' + String(err) };
      }
    }

    // Remote status and 3D generation control
    if (value.type === 'desktop_status') {
      return { connected: true, pendingTransfers: this.transfers.size, activeDevices: Object.keys(this.trust.devices).length };
    }
    if (value.type === 'start_generation') {
      if (this.onStartGeneration) {
        return await this.onStartGeneration(value, device);
      }
      throw new Error('Remote generation is unavailable in this desktop build.');
    }
    if (value.type === 'job_status') {
      if (this.onJobStatus) {
        return await this.onJobStatus(String(value.jobId || ''), device);
      }
      throw new Error('Remote job status is unavailable in this desktop build.');
    }

    if (value.type === 'begin') {
      if (typeof value.transfer !== 'string' || value.transfer.length > 80 || typeof value.name !== 'string' || value.name.length > 255
        || !['image/png', 'image/jpeg', 'image/webp'].includes(value.mime) || !Number.isInteger(value.size) || value.size <= 0 || value.size > MAX_IMAGE
        || typeof value.digest !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value.digest)) throw new Error('Unsupported image or size.');
      const existing = this.transfers.get(device);
      if (existing && existing.id === value.transfer && existing.digest === value.digest && existing.size === value.size && existing.mime === value.mime) {
        existing.seen = at;
        return { accepted: true, offset: existing.offset };
      }
      const total = [...this.transfers.entries()].filter(([id]) => id !== device).reduce((n, [, transfer]) => n + transfer.size, 0);
      if (total + value.size > MAX_IMAGE) throw new Error('Another phone is transferring. Try again shortly.');
      const metadata = parseBeginUploadMetadata(value);
      this.transfers.set(device, { id: value.transfer, name: value.name, mime: value.mime, size: value.size, digest: value.digest,
        data: new Uint8Array(value.size), offset: 0, seen: at, ...(metadata ? { metadata } : {}) });
      return { accepted: true, offset: 0 };
    }
    if (value.type === 'cancel_transfer') {
      if (typeof value.transfer !== 'string' || value.transfer.length > 80) throw new Error('Invalid transfer.');
      const active = this.transfers.get(device);
      if (active?.id === value.transfer) this.transfers.delete(device);
      return { cancelled: true, transfer: value.transfer };
    }
    const transfer = this.transfers.get(device);
    if (!transfer || transfer.id !== value.transfer) {
      if (value.type === 'finish' && typeof value.transfer === 'string') {
        const fingerprint = toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${device}:${value.transfer}`))));
        const recent = this.trust.recentTransfers;
        if (recent && recent[fingerprint] && recent[fingerprint] >= at) {
          throw new Error('This transfer was already submitted. Check desktop intake before sending again.');
        }
      }
      throw new Error('Transfer expired. Send the photo again.');
    }
    transfer.seen = at;
    if (value.type === 'chunk') {
      if (typeof value.bytes !== 'string' || value.bytes.length > 524288) throw new Error('Image chunk too large.');
      const bytes = fromBase64(value.bytes);
      if (bytes.length === 0 || !Number.isInteger(value.offset) || value.offset < 0) throw new Error('Unexpected image chunk.');
      if (value.offset + bytes.length <= transfer.offset) {
        transfer.seen = at;
        return { offset: transfer.offset };
      }
      if (value.offset < transfer.offset && value.offset + bytes.length > transfer.offset) {
        const tail = bytes.subarray(transfer.offset - value.offset);
        if (transfer.offset + tail.length > transfer.size) throw new Error('Unexpected image chunk.');
        transfer.data.set(tail, transfer.offset);
        transfer.offset += tail.length;
        return { offset: transfer.offset };
      }
      if (value.offset > transfer.offset || value.offset + bytes.length > transfer.size) throw new Error('Unexpected image chunk.');
      transfer.data.set(bytes, transfer.offset); transfer.offset += bytes.length;
      return { offset: transfer.offset };
    }
    if (value.type !== 'finish' || transfer.offset !== transfer.size) throw new Error('Incomplete image.');
    try {
      if (toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', transfer.data))) !== transfer.digest) throw new Error('Image checksum mismatch.');
      const fingerprint = toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${device}:${transfer.id}`))));
      const recent = this.trust.recentTransfers ||= {};
      for (const [key, expiry] of Object.entries(recent)) if (expiry < at) delete recent[key];
      if (recent[fingerprint]) throw new Error('This transfer was already submitted. Check desktop intake before sending again.');
      if (Object.keys(recent).length >= 256) throw new Error('Transfer limit reached. Try again in a few minutes.');
      // Durable replay guard precedes intake. A crash in between requires a fresh transfer;
      // it must never silently duplicate a previously imported photo after restart.
      recent[fingerprint] = at + 300000;
      await this.save(this.trust);
      const name = Array.from(transfer.name, character => character === '/' || character === '\\' || character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? '_' : character).join('');
      await this.onFile(new File([transfer.data], name, { type: transfer.mime }), device, transfer.id, transfer.metadata);
      return { stored: true, transfer: transfer.id };
    } finally { this.transfers.delete(device); }
  }
  protected async handle(device: string, id: string, payload: string, direct = false): Promise<string> {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(id) || typeof payload !== 'string') throw new Error('Invalid encrypted message.');
    const peer = this.trust.devices[device];
    if (!peer || this.stopped) throw new Error('Phone is no longer trusted.');
    // Authenticate even cached requests. Share the same replay cache across both transports.
    const command = await decrypt(this.trust.identity, peer.publicKey, device, id, 'request', payload);
    if (this.trust.devices[device]?.publicKey !== peer.publicKey || this.stopped) throw new Error('Phone is no longer trusted.');
    const cacheable = !['workspace_get', 'workspace_asset', 'workspace_download', 'workspace_preview_3d', 'workspace_projects', 'workspace_media_list'].includes(command.type);
    const key = `${device}:${id}`;
    for (const [replyId, reply] of this.replies) if (reply.expires < Date.now()) this.replies.delete(replyId);
    if (cacheable && this.replies.size >= 1024 && !this.replies.has(key)) throw new Error('Desktop command window is full. Wait a moment and retry.');
    const cached = cacheable ? this.replies.get(key) : undefined;
    if (cached && cached.expires > Date.now()) return cached.payload;
    const pending = this.handling.get(key);
    if (pending) return pending;
    const task = (async () => {
      let result;
      try { result = await this.command(device, command, direct); }
      catch (error) { result = { error: error instanceof Error ? error.message : 'Command failed.' }; }
      const reply = await encrypt(this.trust.identity, peer.publicKey, device, id, 'response', result);
      if (cacheable) {
        this.replies.set(key, { payload: reply, expires: Date.now() + 180000 });
        if (command.type === 'chunk') {
          // The sender waits for each chunk ACK. Keep a bounded retry tail, not
          // thousands of chunk replies that would exhaust the command window.
          const keys = this.chunkReplyKeys.get(device) || []; keys.push(key);
          while (keys.length > 32) this.replies.delete(keys.shift()!);
          this.chunkReplyKeys.set(device, keys);
        }
      }
      return reply;
    })();
    this.handling.set(key, task);
    try { return await task; } finally { this.handling.delete(key); }
  }
  private async poll(): Promise<void> {
    if (this.stopped || this.running) return;
    this.running = true;
    try {
      for (const id of [...(this.trust.revocations || [])]) {
        await this.request(`/devices/${id}`, undefined, 'DELETE');
        this.trust.revocations = this.trust.revocations?.filter(value => value !== id);
        await this.save(this.trust);
      }
      const pending = await this.request<Array<Omit<PairRequest, 'number'>>>('/requests');
      const requests = await Promise.all(pending.map(async item => ({ ...item, number: await safetyNumber(this.trust.identity, item.publicKey, item.id) })));
      if (this.stopped) return;
      this.onRequests(requests);
      const messages = await this.request<Array<{ id: string; device: string; payload: string }>>('/messages');
      for (const message of messages) {
        if (this.stopped) return;
        if (!this.trust.devices[message.device]) continue;
        const payload = await this.handle(message.device, message.id, message.payload);
        await this.request(`/messages/${message.id}`, { payload });
      }
      for (const [id, reply] of this.replies) if (reply.expires < Date.now()) this.replies.delete(id);
      this.onError('');
    } catch (error) { if (!this.stopped) this.onError(error instanceof Error ? error.message : 'Pairing service unavailable.'); }
    finally { this.running = false; if (!this.stopped) this.timer = setTimeout(() => void this.poll(), 1500); }
  }
}
