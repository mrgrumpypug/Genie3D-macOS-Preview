import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PeerDesktop } from '../src/features/phone/peerDesktop.ts';
import { createIdentity, uploadRemote, remoteCommand } from '../src/features/phone/remoteClient.ts';
import { PEER_SERVICE } from '../src/features/phone/peerDiscovery.ts';
import { TransferControl } from '../../Genie3D-Companion/apps/pwa/src/services/transferControl.ts';

class MemorySocket {
  static OPEN = 1; static all = new Set(); readyState = 0;
  constructor() { MemorySocket.all.add(this); queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
  send(text) {
    const message = JSON.parse(text);
    if (message[0] === 'REQ') { this.subscription = message[1]; this.filter = message[2]; queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['EOSE', this.subscription]) })); }
    if (message[0] === 'EVENT') for (const socket of MemorySocket.all) if (socket.readyState === 1 && socket.filter?.authors.includes(message[1].pubkey)) queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify(['EVENT', socket.subscription, message[1]]) }));
  }
  close() { this.readyState = 3; MemorySocket.all.delete(this); this.onclose?.(); }
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(t, beforeCommand = async () => {}) {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = MemorySocket; t.after(() => { globalThis.WebSocket = original; });
  const trust = await PeerDesktop.register(), identity = await createIdentity();
  trust.devices.phone = { name: 'Phone', publicKey: identity.publicKey };
  const received = [], commands = [];
  class Receiver extends PeerDesktop {
    async command(device, command) { commands.push(command.type); await beforeCommand(command); return super.command(device, command); }
  }
  const desktop = new Receiver(trust, async () => {}, async file => received.push(new Uint8Array(await file.arrayBuffer())), () => {}, () => {});
  desktop.start(); t.after(() => desktop.stop());
  const phone = { service: PEER_SERVICE, deviceId: 'phone', deviceToken: '', identity, desktopPublicKey: trust.identity.publicKey, name: 'Computer' };
  await remoteCommand(phone, { type: 'ping' });
  return { phone, received, commands };
}

test('pause stops scheduling chunks; cancellation aborts a paused upload and releases receiver memory', { timeout: 8000 }, async t => {
  const { phone, received, commands } = await fixture(t);
  const control = new TransferControl(); let progress = 0;
  const bytes = new Uint8Array(100000).fill(71);
  const upload = uploadRemote(phone, new File([bytes], 'photo.jpg', { type: 'image/jpeg' }), value => { progress = value; control.pause(); }, { signal: control.signal, waitUntilReady: () => control.waitUntilReady() });
  const rejected = assert.rejects(upload, { name: 'AbortError' });
  for (let i = 0; i < 100 && !control.paused; i++) await delay(5);
  assert.equal(control.paused, true); const stoppedAt = progress;
  const chunks = commands.filter(value => value === 'chunk').length;
  await delay(60); assert.equal(progress, stoppedAt); assert.equal(commands.filter(value => value === 'chunk').length, chunks);
  assert.equal((await remoteCommand(phone, { type: 'desktop_status' })).pendingTransfers, 1);
  control.cancel(); await rejected;
  assert.equal((await remoteCommand(phone, { type: 'desktop_status' })).pendingTransfers, 0);
  assert.equal(received.length, 0); assert.ok(commands.includes('cancel_transfer'));
  await uploadRemote(phone, new File([bytes], 'next.jpg', { type: 'image/jpeg' }));
  assert.deepEqual(received, [bytes]);
});

test('resume after receiver lease expiration safely restarts bytes and commits one exact photo', { timeout: 8000 }, async t => {
  const { phone, received, commands } = await fixture(t);
  const control = new TransferControl(); let paused = false;
  const originalNow = Date.now; let advance = 0;
  Date.now = () => originalNow() + advance; t.after(() => { Date.now = originalNow; });
  const bytes = new Uint8Array(50000).map((_, index) => index % 251);
  const upload = uploadRemote(phone, new File([bytes], 'resume.jpg', { type: 'image/jpeg' }), () => { if (!paused) { paused = true; control.pause(); } }, { signal: control.signal, waitUntilReady: () => control.waitUntilReady() });
  for (let i = 0; i < 100 && !control.paused; i++) await delay(5);
  await delay(20); advance = 200000; control.resume();
  await upload;
  assert.equal(commands.filter(value => value === 'begin').length, 2);
  assert.equal(commands.filter(value => value === 'finish').length, 1);
  assert.deepEqual(received, [bytes]);
});

test('canceling a stale transfer id does not delete the current receiver buffer', { timeout: 8000 }, async t => {
  const { phone } = await fixture(t);
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new Uint8Array([1]))).toString('base64');
  await remoteCommand(phone, { type: 'begin', transfer: 'active', name: 'photo.jpg', mime: 'image/jpeg', size: 1, digest });
  await remoteCommand(phone, { type: 'cancel_transfer', transfer: 'different' });
  assert.equal((await remoteCommand(phone, { type: 'desktop_status' })).pendingTransfers, 1);
  await remoteCommand(phone, { type: 'cancel_transfer', transfer: 'active' });
  assert.equal((await remoteCommand(phone, { type: 'desktop_status' })).pendingTransfers, 0);
});

test('cancel aborts an in-flight encrypted request and closes its retry room', { timeout: 8000 }, async t => {
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const { phone, received } = await fixture(t, async command => { if (command.type === 'chunk') { entered(); await held; } });
  const control = new TransferControl();
  const result = assert.rejects(uploadRemote(phone, new File([new Uint8Array(50000)], 'cancel.jpg', { type: 'image/jpeg' }), undefined, { signal: control.signal }), { name: 'AbortError' });
  await waiting; control.cancel(); await result;
  assert.equal((await remoteCommand(phone, { type: 'desktop_status' })).pendingTransfers, 0);
  release(); await delay(40);
  assert.equal(received.length, 0);
  assert.ok(MemorySocket.all.size <= 3, 'request retry sockets must close; only desktop listener sockets remain');
});
