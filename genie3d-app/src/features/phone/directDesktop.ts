import { RemoteDesktop } from './remoteDesktop.ts';
import type { DesktopTrust, PairRequest } from './remoteDesktop.ts';
import { createIdentity, safetyNumber } from './remoteClient.ts';
import { directAddress, DIRECT_PREFIX } from './directProtocol.ts';

export type DirectConnectionState =
  | 'off'
  | 'checking'
  | 'ready_to_pair'
  | 'awaiting_approval'
  | 'connecting'
  | 'connected'
  | 'retrying'
  | 'unavailable';

type Pending = PairRequest & { token: string; status: 'pending' | 'approved' | 'declined'; epoch: number };
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export class DirectDesktop extends RemoteDesktop {
  private pending = new Map<string, Pending>();
  private verifiedDevices = new Set<string>();
  private currentCode = '';
  private expires = 0;
  private epoch = 0;
  private attempts = 0;
  private windowStart = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private approval = false;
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

  static async register(address: string): Promise<DesktopTrust> {
    return { service: DIRECT_PREFIX + directAddress(address), desktopId: crypto.randomUUID(), desktopToken: '', identity: await createIdentity(), devices: {} };
  }
  override start(): void {
    this.stopped = false;
    this.setState('ready_to_pair');
  }
  override stop(): void {
    this.epoch++;
    this.currentCode = '';
    this.pending.clear();
    this.verifiedDevices.clear();
    clearTimeout(this.expiryTimer);
    super.stop();
    this.setState('off');
  }
  override async code(): Promise<{ code: string; expiresAt: number }> {
    if (this.stopped) throw new Error('Desktop connection is closed.');
    this.epoch++; this.pending.clear(); this.onRequests([]);
    this.setState(this.verifiedDevices.size > 0 ? 'connected' : 'ready_to_pair');
    this.currentCode = Array.from(crypto.getRandomValues(new Uint8Array(8)), n => alphabet[n & 31]).join('');
    this.expires = Date.now() + 300000;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => {
      this.currentCode = '';
      this.pending.clear();
      this.onRequests([]);
      if (!this.stopped) this.setState(this.verifiedDevices.size > 0 ? 'connected' : 'ready_to_pair');
    }, 300000);
    return { code: this.currentCode.slice(0, 4) + '-' + this.currentCode.slice(4), expiresAt: this.expires };
  }
  override async decide(request: PairRequest, approved: boolean): Promise<void> {
    const item = this.pending.get(request.id);
    if (this.approval || !item || item.status !== 'pending' || item.publicKey !== request.publicKey || item.expiresAt < Date.now() || item.epoch !== this.epoch) throw new Error('Pairing request expired or another approval is in progress.');
    this.approval = true;
    try {
      if (approved) {
        const normalizedName = item.name.trim().toLowerCase();
        const removedEntries: Array<[string, { name: string; publicKey: string }]> = [];
        if (normalizedName) {
          for (const [otherId, otherDevice] of Object.entries(this.trust.devices)) {
            if (otherId !== item.id && otherDevice.name.trim().toLowerCase() === normalizedName) {
              removedEntries.push([otherId, otherDevice]);
              delete this.trust.devices[otherId];
            }
          }
        }
        this.trust.devices[item.id] = { name: item.name, publicKey: item.publicKey };
        try { await this.save(this.trust); } catch (error) {
          delete this.trust.devices[item.id];
          for (const [otherId, otherDevice] of removedEntries) this.trust.devices[otherId] = otherDevice;
          throw error;
        }
        // Never approve after stop/refresh/revoke changed the invitation during persistence.
        if (this.stopped || item.epoch !== this.epoch || this.trust.devices[item.id]?.publicKey !== item.publicKey) {
          delete this.trust.devices[item.id];
          for (const [otherId, otherDevice] of removedEntries) this.trust.devices[otherId] = otherDevice;
          await this.save(this.trust);
          throw new Error('Pairing invitation changed. Try again.');
        }
        for (const [otherId] of removedEntries) {
          this.verifiedDevices.delete(otherId);
          this.dropDeviceRuntime(otherId);
        }
        this.currentCode = '';
        for (const other of this.pending.values()) if (other.id !== item.id) other.status = 'declined';
      }
      item.status = approved ? 'approved' : 'declined';
      this.publish();
      if (approved) {
        this.setState('connecting');
      } else if (![...this.pending.values()].some(p => p.status === 'pending')) {
        this.setState(this.verifiedDevices.size > 0 ? 'connected' : 'ready_to_pair');
      }
    } finally { this.approval = false; }
  }
  override async revoke(id: string): Promise<void> {
    this.verifiedDevices.delete(id);
    await super.revoke(id);
    if (!this.stopped) {
      if ([...this.pending.values()].some(p => p.status === 'pending')) this.setState('awaiting_approval');
      else if (this.verifiedDevices.size > 0) this.setState('connected');
      else this.setState('ready_to_pair');
    }
  }
  private publish(): void { this.onRequests([...this.pending.values()].filter(item => item.status === 'pending').map(({ token: _token, status: _status, epoch: _epoch, ...request }) => request)); }
  async dispatch(value: any): Promise<unknown> {
    if (this.stopped || !value || typeof value !== 'object') throw new Error('Desktop is unavailable.');
    if (value.op === 'pair') {
      const now = Date.now();
      if (now - this.windowStart > 60000) { this.windowStart = now; this.attempts = 0; }
      if (++this.attempts > 20) throw new Error('Too many pairing attempts. Wait a minute and try again.');
      for (const [id, item] of this.pending) if (item.expiresAt < now) this.pending.delete(id);
      if (!this.currentCode || now > this.expires || typeof value.code !== 'string' || value.code.replace(/[ -]/g, '').toUpperCase() !== this.currentCode) throw new Error('Invalid or expired pairing code.');
      if (this.pending.size >= 4 || Object.keys(this.trust.devices).length >= 8) throw new Error('Pairing limit reached. Close pending requests or forget a device.');
      if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 64 || typeof value.publicKey !== 'string' || value.publicKey.length !== 88) throw new Error('Invalid phone identity.');
      const epoch = this.epoch, id = crypto.randomUUID();
      const number = await safetyNumber(this.trust.identity, value.publicKey, id);
      if (this.stopped || epoch !== this.epoch || !this.currentCode || this.pending.size >= 4) throw new Error('Invitation changed. Try again.');
      const item: Pending = { id, publicKey: value.publicKey, name: value.name.trim(), number, expiresAt: Math.min(this.expires, Date.now() + 120000), token: crypto.randomUUID(), status: 'pending', epoch };
      this.pending.set(id, item); this.publish();
      this.setState('awaiting_approval');
      return { requestId: id, token: item.token, publicKey: this.trust.identity.publicKey, expiresAt: item.expiresAt };
    }
    if (value.op === 'status' || value.op === 'cancel') {
      const item = this.pending.get(value.id);
      if (!item || item.token !== value.token || item.expiresAt < Date.now()) throw new Error('Pairing request expired.');
      if (value.op === 'cancel') {
        if (item.status === 'pending') this.pending.delete(item.id);
        this.publish();
        if (![...this.pending.values()].some(p => p.status === 'pending')) {
          this.setState(this.verifiedDevices.size > 0 ? 'connected' : 'ready_to_pair');
        }
        return {};
      }
      return { status: item.status === 'approved' && !this.trust.devices[item.id] ? 'declined' : item.status };
    }
    if (value.op === 'command') {
      // Reject negotiation here: this mode uses only the addressed HTTPS connection.
      const payload = await this.handle(value.device, value.id, value.payload, true);
      if (this.trust.devices[value.device]) {
        this.verifiedDevices.add(value.device);
        if (![...this.pending.values()].some(p => p.status === 'pending')) {
          this.setState('connected');
        }
      }
      return { payload };
    }
    throw new Error('Unsupported Companion operation.');
  }
}
