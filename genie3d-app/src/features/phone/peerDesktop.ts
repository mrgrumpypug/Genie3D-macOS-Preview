import { RemoteDesktop } from './remoteDesktop.ts';
import type { DesktopTrust, PairRequest } from './remoteDesktop.ts';
import type { DirectConnectionState } from './directDesktop.ts';
import { createIdentity, safetyNumber, sharedSecret } from './remoteClient.ts';
import { DiscoveryRoom, PEER_SERVICE, codeSecret, createPeerCode } from './peerDiscovery.ts';

// The desktop is the application server. Discovery carries encrypted pairing/SDP and encrypted fallback RPC envelopes.
export class PeerDesktop extends RemoteDesktop {
  private pairing: DiscoveryRoom | null = null;
  private expires = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private pending = new Map<string, PairRequest>();
  private consumed = '';
  private rooms = new Map<string, DiscoveryRoom>();
  private opening = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private lastSeen = new Map<string, number>();
  private activeChannels = new Set<string>();
  private startGraceTimer: ReturnType<typeof setTimeout> | undefined;
  private idleState(): DirectConnectionState {
    return (this.activeChannels.size > 0 || [...this.lastSeen.values()].some(time => Date.now() - time < 25000))
      ? 'connected'
      : 'ready_to_pair';
  }
  protected override onPeerChannelState(device: string, open: boolean): void {
    if (open && this.trust.devices[device]) {
      this.activeChannels.add(device);
      this.lastSeen.set(device, Date.now());
      if (!this.pending.size) this.setState('connected');
      return;
    }
    this.activeChannels.delete(device);
    this.lastSeen.delete(device);
    if (!this.stopped && !this.pending.size) this.setState(this.idleState());
  }
  protected override async command(device: string, value: any, direct = false): Promise<unknown> {
    const result = await super.command(device, value, direct);
    if (this.trust.devices[device] && value.type !== 'webrtc-offer') { this.lastSeen.set(device, Date.now()); if (!this.pending.size) this.setState('connected'); }
    return result;
  }
  private state: DirectConnectionState = 'off';
  private onState?: (state: DirectConnectionState) => void;

  constructor(
    trust: DesktopTrust,
    save: (value: DesktopTrust) => Promise<void>,
    onFile: (file: File, device: string, transfer: string) => Promise<void>,
    onRequests: (requests: PairRequest[]) => void,
    onError: (error: string) => void,
    onStartGeneration?: (params: any, device: string) => Promise<any>,
    onJobStatus?: (jobId: string, device: string) => Promise<any>,
    onState?: (state: DirectConnectionState) => void,
  ) {
    super(trust, save, onFile, onRequests, onError, onStartGeneration, onJobStatus);
    this.onState = onState;
  }

  get connectionState(): DirectConnectionState {
    return this.state;
  }

  private setState(next: DirectConnectionState): void {
    if (this.state !== next) {
      this.state = next;
      this.onState?.(next);
    }
  }

  static async register(): Promise<DesktopTrust> {
    return { service: PEER_SERVICE, desktopId: crypto.randomUUID(), desktopToken: '', identity: await createIdentity(), devices: {} };
  }
  override start(): void {
    this.stopped = false;
    clearTimeout(this.retryTimer);
    clearTimeout(this.startGraceTimer);
    const generation = this.generation;
    const deviceIds = Object.keys(this.trust.devices);
    const scheduleNext = () => {
      if (this.stopped || this.generation !== generation) return;
      this.retryTimer = setTimeout(() => {
        if (this.stopped || this.generation !== generation) return;
        if (!this.pending.size) this.setState(this.idleState());
        for (const id of Object.keys(this.trust.devices)) void this.listen(id);
        scheduleNext();
      }, 5000);
      (this.retryTimer as any).unref?.();
    };
    if (deviceIds.length > 0) {
      this.setState('connecting');
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(this.startGraceTimer);
        if (this.stopped || this.generation !== generation) return;
        if (!this.pending.size && this.state !== 'connected' && this.state !== 'awaiting_approval') {
          this.setState(this.idleState());
        }
      };
      this.startGraceTimer = setTimeout(settle, 2000);
      (this.startGraceTimer as any).unref?.();
      void Promise.allSettled(deviceIds.map(id => this.listen(id))).then(settle);
    } else {
      this.setState(this.idleState());
    }
    scheduleNext();
  }
  override stop(): void {
    this.generation++; clearTimeout(this.expiryTimer); clearTimeout(this.retryTimer); clearTimeout(this.startGraceTimer);
    this.pairing?.close(); this.pairing = null;
    for (const room of this.rooms.values()) room.close(); this.rooms.clear(); this.pending.clear(); this.lastSeen.clear(); this.activeChannels.clear();
    super.stop();
    this.setState('off');
  }
  override async code(): Promise<{ code: string; expiresAt: number }> {
    this.pairing?.close(); this.pending.clear(); this.onRequests([]); this.consumed = '';
    clearTimeout(this.expiryTimer);
    const generation = ++this.generation;
    const code = createPeerCode(); this.expires = Date.now() + 300000;
    this.setState(this.idleState());
    const room = await DiscoveryRoom.open(await codeSecret(code), 'pairing', message => {
      if (message.type !== 'hello' || this.stopped || this.expires < Date.now() || generation !== this.generation) return;
      if (typeof message.publicKey !== 'string' || message.publicKey.length !== 88 || typeof message.name !== 'string') return;
      void (async () => {
        if (this.consumed) {
          if (this.consumed === message.id && this.trust.devices[message.id]?.publicKey === message.publicKey) {
            await this.pairing?.send({ type: 'challenge', id: message.id, publicKey: this.trust.identity.publicKey });
            await this.pairing?.send({ type: 'decision', id: message.id, approved: true, publicKey: this.trust.identity.publicKey });
          }
          return;
        }
        const existing = this.pending.get(message.id);
        if (existing && existing.publicKey !== message.publicKey) return;
        if (!existing) {
          if (this.pending.size >= 4 || Object.keys(this.trust.devices).length >= 8) return;
          const number = await safetyNumber(this.trust.identity, message.publicKey as string, message.id);
          if (this.stopped || generation !== this.generation || this.consumed) return;
          this.pending.set(message.id, { id: message.id, name: String(message.name).slice(0, 64), publicKey: message.publicKey as string, number, expiresAt: this.expires });
          this.onRequests([...this.pending.values()]);
          this.setState('awaiting_approval');
        }
        await this.pairing?.send({ type: 'challenge', id: message.id, publicKey: this.trust.identity.publicKey });
      })().catch(() => {});
    });
    if (this.stopped || generation !== this.generation) { room.close(); throw new Error('Pairing was replaced. Generate a fresh code.'); }
    this.pairing = room; this.onError('');
    this.expiryTimer = setTimeout(() => {
      room.close();
      this.pending.clear();
      this.onRequests([]);
      if (!this.stopped) this.setState(this.idleState());
    }, 300000);
    return { code, expiresAt: this.expires };
  }
  override async decide(request: PairRequest, approved: boolean): Promise<void> {
    const pending = this.pending.get(request.id);
    if (!pending || pending.publicKey !== request.publicKey || this.expires < Date.now() || this.consumed) throw new Error('Pairing request expired.');
    if (approved) {
      this.consumed = request.id;
      const normalizedName = pending.name.trim().toLowerCase();
      const removedEntries: Array<[string, { name: string; publicKey: string }]> = [];
      if (normalizedName) {
        for (const [otherId, otherDevice] of Object.entries(this.trust.devices)) {
          if (otherId !== request.id && otherDevice.name.trim().toLowerCase() === normalizedName) {
            removedEntries.push([otherId, otherDevice]);
            delete this.trust.devices[otherId];
          }
        }
      }
      this.trust.devices[request.id] = { name: pending.name, publicKey: pending.publicKey };
      try { await this.save(this.trust); }
      catch (error) {
        delete this.trust.devices[request.id];
        for (const [otherId, otherDevice] of removedEntries) this.trust.devices[otherId] = otherDevice;
        this.consumed = '';
        throw error;
      }
      for (const [otherId] of removedEntries) {
        this.lastSeen.delete(otherId);
        this.activeChannels.delete(otherId);
        this.rooms.get(otherId)?.close();
        this.rooms.delete(otherId);
        this.dropDeviceRuntime(otherId);
      }
      this.setState('connecting');
      await this.listen(request.id);
    }
    await this.pairing?.send({ type: 'decision', id: request.id, approved, publicKey: this.trust.identity.publicKey });
    this.pending.delete(request.id);
    if (approved) this.pending.clear();
    this.onRequests([...this.pending.values()]);
    if (!approved) {
      this.setState(this.pending.size > 0 ? 'awaiting_approval' : this.idleState());
    }
  }
  override async revoke(id: string): Promise<void> {
    this.lastSeen.delete(id);
    this.activeChannels.delete(id);
    this.rooms.get(id)?.close(); this.rooms.delete(id);
    await super.revoke(id);
    if (!this.stopped) {
      this.setState(this.pending.size > 0 ? 'awaiting_approval' : this.idleState());
    }
  }
  private async listen(device: string): Promise<void> {
    if (this.rooms.has(device) || this.opening.has(device) || this.stopped) return;
    const peer = this.trust.devices[device]; if (!peer) return;
    this.opening.add(device);
    const replies = new Map<string, Promise<unknown>>();
    try {
      const room = await DiscoveryRoom.open(new Uint8Array(await sharedSecret(this.trust.identity, peer.publicKey)), `device:${device}`, message => {
        if (message.type !== 'offer' || !message.sdp || this.trust.devices[device]?.publicKey !== peer.publicKey || this.stopped) return;
        const sdpObj = message.sdp as Record<string, unknown>;
        if (typeof sdpObj === 'object' && typeof sdpObj.rpc === 'string') {
          void this.handle(device, message.id, sdpObj.rpc).then(payload => {
            if (this.trust.devices[device]?.publicKey === peer.publicKey) {
              return this.rooms.get(device)?.send({ type: 'answer', id: message.id, sdp: { rpc: payload } });
            }
          }).catch(() => {});
          return;
        }
        if (!replies.has(message.id)) {
          if (replies.size >= 16) replies.delete(replies.keys().next().value!);
          replies.set(message.id, this.command(device, { type: 'webrtc-offer', sdp: message.sdp, sentAt: Date.now() }));
        }
        void replies.get(message.id)!.then((answer: any) => {
          if (answer?.sdp && this.trust.devices[device]?.publicKey === peer.publicKey) {
            return this.rooms.get(device)?.send({ type: 'answer', id: message.id, sdp: answer.sdp });
          }
        }).catch(() => {});
      });
      if (this.stopped || this.trust.devices[device]?.publicKey !== peer.publicKey) room.close();
      else { this.rooms.set(device, room); this.onError(''); }
    } catch (error) { if (!this.stopped) this.onError(error instanceof Error ? error.message : 'Peer discovery unavailable.'); }
    finally { this.opening.delete(device); }
  }
}
