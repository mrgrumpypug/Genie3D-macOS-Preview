// Discovery only: ephemeral encrypted pairing/SDP. No photos or application commands.
// Relays are untrusted, may retain events despite expiry, and observe IPs/timing.
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools/pure';
export const PEER_SERVICE = 'peer://genie3d-v1';
export const DISCOVERY_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'];
const encoder = new TextEncoder();
const KIND = 29042;
const allowed = new Set(['hello', 'challenge', 'decision', 'offer', 'answer']);
const fields: Record<string, string[]> = { hello: ['name', 'publicKey'], challenge: ['publicKey'], decision: ['approved', 'publicKey'], offer: ['sdp'], answer: ['sdp'] };
const valid = (message: Introduction) => allowed.has(message.type) && typeof message.id === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(message.id) && Object.keys(message).every(key => ['type', 'id', 'at', ...fields[message.type]].includes(key));
export type Introduction = { type: string; id: string; [key: string]: unknown };
const b64 = (bytes: Uint8Array) => btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''));
const un64 = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0));
export function normalizePeerCode(value: string): string {
  const code = value.toUpperCase().replace(/[ -]/g, '');
  if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(code)) throw new Error('Enter the eight-character desktop pairing code.');
  return code;
}
export function createPeerCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), n => alphabet[n % 32]).join('').replace(/(.{4})(.{4})/, '$1-$2');
}
export async function codeSecret(code: string): Promise<Uint8Array<ArrayBuffer>> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(normalizePeerCode(code)), 'PBKDF2', false, ['deriveBits']);
  // The room's public routing key also requires the password KDF, preventing a cheap
  // unsalted hash lookup of short codes. SAS approval remains mandatory at endpoints.
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode('genie3d-peer-code-v1'), iterations: 210000 }, material, 256));
}
export class DiscoveryRoom {
  private sockets = new Set<WebSocket>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;
  private seen = new Map<string, number>();
  private windowAt = 0;
  private windowFrames = 0;
  private signing: Uint8Array<ArrayBuffer>;
  private aes: CryptoKey;
  readonly publicKey: string;
  private receiver: (message: Introduction) => void;
  private constructor(signing: Uint8Array<ArrayBuffer>, aes: CryptoKey, receiver: (message: Introduction) => void) {
    this.signing = signing; this.aes = aes; this.publicKey = getPublicKey(signing); this.receiver = receiver;
  }
  static async open(secret: Uint8Array<ArrayBuffer>, context: string, receiver: (message: Introduction) => void, relays = DISCOVERY_RELAYS): Promise<DiscoveryRoom> {
    const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits', 'deriveKey']);
    const parameters = (purpose: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(context), info: encoder.encode(`genie3d-discovery-v1:${purpose}`) });
    const signing = new Uint8Array(await crypto.subtle.deriveBits(parameters('signing'), material, 256));
    const aes = await crypto.subtle.deriveKey(parameters('encryption'), material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const room = new DiscoveryRoom(signing, aes, receiver);
    try { await Promise.any(relays.map(url => room.connect(url))); return room; }
    catch { room.close(); throw new Error('Device discovery is unavailable. Check internet access and try again.'); }
  }
  private later(callback: () => void, ms: number): void {
    const timer = setTimeout(() => { this.timers.delete(timer); callback(); }, ms); this.timers.add(timer);
  }
  private connect(url: string, attempt = 0): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('Discovery closed.'));
      const endpoint = new URL(url);
      if (endpoint.protocol !== 'wss:' && !(endpoint.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(endpoint.hostname))) return reject(new Error('Discovery requires WSS.'));
      const socket = new WebSocket(url); this.sockets.add(socket);
      let ready = false;
      const subscription = crypto.randomUUID();
      const timeout = setTimeout(() => { this.timers.delete(timeout); reject(new Error('Discovery timed out.')); socket.close(); }, 12000);
      this.timers.add(timeout);
      socket.onopen = () => socket.send(JSON.stringify(['REQ', subscription, { kinds: [KIND], authors: [this.publicKey], since: Math.floor(Date.now() / 1000) - 5, limit: 0 }]));
      socket.onmessage = event => {
        if (typeof event.data !== 'string' || event.data.length > 65536) return;
        try {
          const value = JSON.parse(event.data);
          if (value[0] === 'EOSE' && value[1] === subscription) { ready = true; clearTimeout(timeout); this.timers.delete(timeout); resolve(); }
          if (value[0] === 'EVENT' && value[1] === subscription) void this.receive(value[2]);
          if (value[0] === 'CLOSED' && value[1] === subscription) socket.close();
        } catch { /* Untrusted relay frames never enter application state. */ }
      };
      socket.onerror = () => { clearTimeout(timeout); this.timers.delete(timeout); reject(new Error('Discovery connection failed.')); };
      socket.onclose = () => {
        clearTimeout(timeout); this.timers.delete(timeout); this.sockets.delete(socket);
        if (!ready) reject(new Error('Discovery disconnected.'));
        if (!this.closed) this.later(() => { void this.connect(url, attempt + 1).catch(() => {}); }, Math.min(15000, 1000 * 2 ** Math.min(attempt, 4)));
      };
    });
  }
  private async receive(event: any): Promise<void> {
    try {
      const now = Math.floor(Date.now() / 1000);
      if (now - this.windowAt >= 30) { this.windowAt = now; this.windowFrames = 0; }
      if (this.closed || event?.kind !== KIND || event.pubkey !== this.publicKey || typeof event.id !== 'string' || this.seen.has(event.id)) return;
      if (++this.windowFrames > 600) return;
      if (!Number.isInteger(event.created_at) || Math.abs(event.created_at - now) > 120
        || typeof event.content !== 'string' || event.content.length > 50000 || !verifyEvent(event)) return;
      for (const [id, expiry] of this.seen) if (expiry < now) this.seen.delete(id);
      if (this.seen.size >= 1024) return;
      this.seen.set(event.id, now + 120);
      const data = un64(event.content);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(0, 12), additionalData: encoder.encode(this.publicKey) }, this.aes, data.subarray(12));
      const message = JSON.parse(new TextDecoder().decode(plain));
      if (this.closed || !valid(message) || !Number.isFinite(message.at) || Math.abs(Date.now() - message.at) > 120000) return;
      this.receiver(message);
    } catch { /* Invalid signature, ciphertext or payload: ignored. */ }
  }
  async send(message: Introduction): Promise<void> {
    if (this.closed || !valid(message)) throw new Error('Discovery accepts pairing and connection setup only.');
    const text = JSON.stringify({ ...message, at: Date.now() });
    if (text.length > 24000) throw new Error('Connection introduction is too large.');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(this.publicKey) }, this.aes, encoder.encode(text)));
    const packed = new Uint8Array(iv.length + ciphertext.length); packed.set(iv); packed.set(ciphertext, iv.length);
    const event = finalizeEvent({ kind: KIND, created_at: Math.floor(Date.now() / 1000), tags: [['expiration', String(Math.floor(Date.now() / 1000) + 120)]], content: b64(packed) }, this.signing);
    const open = [...this.sockets].filter(socket => socket.readyState === WebSocket.OPEN);
    if (!open.length) throw new Error('Discovery disconnected. Reconnecting…');
    for (const socket of open) socket.send(JSON.stringify(['EVENT', event]));
  }
  close(): void {
    this.closed = true; for (const timer of this.timers) clearTimeout(timer); this.timers.clear();
    for (const socket of this.sockets) { socket.onclose = null; socket.close(); } this.sockets.clear(); this.seen.clear(); this.signing.fill(0);
  }
}
