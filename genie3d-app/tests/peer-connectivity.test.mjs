import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DiscoveryRoom, codeSecret, createPeerCode, normalizePeerCode, PEER_SERVICE } from '../src/features/phone/peerDiscovery.ts';
import { PeerDesktop } from '../src/features/phone/peerDesktop.ts';
import { requestPeerPairing, requestPairing, remoteCommand, uploadRemote } from '../src/features/phone/remoteClient.ts';

class MemorySocket {
  static OPEN = 1;
  static all = new Set();
  static events = [];
  readyState = 0;
  constructor() { MemorySocket.all.add(this); queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
  send(text) {
    const message = JSON.parse(text);
    if (message[0] === 'REQ') {
      this.subscription = message[1]; this.filter = message[2];
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['EOSE', this.subscription]) }));
    }
    if (message[0] === 'EVENT') {
      MemorySocket.events.push(message[1]);
      for (const socket of MemorySocket.all) if (socket.readyState === 1 && socket.filter?.authors.includes(message[1].pubkey)) {
        queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify(['EVENT', socket.subscription, message[1]]) }));
      }
    }
  }
  close() { this.readyState = 3; MemorySocket.all.delete(this); this.onclose?.(); }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test('discovery isolates rooms, encrypts content, deduplicates relays, rejects application traffic and releases sockets', async t => {
  const original = globalThis.WebSocket; globalThis.WebSocket = MemorySocket;
  t.after(() => { globalThis.WebSocket = original; });
  const secret = await codeSecret('ABCD-EFGH'); const received = [], unrelated = [];
  const first = await DiscoveryRoom.open(secret, 'test', () => {});
  const second = await DiscoveryRoom.open(secret, 'test', message => received.push(message));
  const third = await DiscoveryRoom.open(secret, 'different', message => unrelated.push(message));
  t.after(() => { first.close(); second.close(); third.close(); });
  await first.send({ type: 'hello', id: 'message', name: 'private device name' }); await settle();
  assert.equal(received.length, 1); assert.equal(unrelated.length, 0);
  assert.ok(MemorySocket.events.every(event => !event.content.includes('private device name')));
  await assert.rejects(first.send({ type: 'chunk', id: 'photo', bytes: 'AQI=' }), /pairing and connection/);
  const prior = MemorySocket.events.at(-1);
  await second.receive({ ...prior, content: prior.content.slice(0, -3) + 'AAA' }); await settle();
  assert.equal(received.length, 1);
  first.close(); second.close(); third.close(); assert.equal(MemorySocket.all.size, 0);
});

test('locally generated code pairs with actual matching ECDH/SAS, persists trust, consumes code and revokes without HTTP host', { timeout: 8000 }, async t => {
  const original = globalThis.WebSocket, fetch = globalThis.fetch;
  globalThis.WebSocket = MemorySocket; globalThis.fetch = () => { throw new Error('Unexpected HTTP mailbox'); };
  t.after(() => { globalThis.WebSocket = original; globalThis.fetch = fetch; });
  let requests = [], number, approved = false, saved;
  const trust = await PeerDesktop.register();
  const decide = () => {
    if (number && requests.length && !approved) { assert.equal(number, requests[0].number); approved = true; void desktop.decide(requests[0], true); }
  };
  const desktop = new PeerDesktop(trust, async value => { saved = structuredClone(value); }, async () => {}, value => { requests = value; decide(); }, () => {});
  desktop.start(); t.after(() => desktop.stop());
  const code = await desktop.code(); assert.match(code.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const phone = await requestPeerPairing(code.code, 'Phone', value => { number = value; decide(); });
  assert.equal(phone.service, PEER_SERVICE); assert.equal(phone.deviceToken, '');
  assert.equal(saved.devices[phone.deviceId].publicKey, phone.identity.publicKey);
  const abort = new AbortController(); setTimeout(() => abort.abort(), 80);
  await assert.rejects(requestPeerPairing(code.code, 'Other phone', () => {}, abort.signal), { name: 'AbortError' });
  assert.equal(Object.keys(trust.devices).length, 1);
  await desktop.revoke(phone.deviceId); assert.deepEqual(saved.devices, {});
  desktop.stop(); assert.equal(MemorySocket.all.size, 0);
});

test('QR link or 8-letter code pairs with PeerDesktop, transfers verified photos and controls remote 3D generation without UPnP', { timeout: 10000 }, async t => {
  const original = globalThis.WebSocket, fetch = globalThis.fetch;
  globalThis.WebSocket = MemorySocket; globalThis.fetch = () => { throw new Error('Unexpected HTTP mailbox'); };
  t.after(() => { globalThis.WebSocket = original; globalThis.fetch = fetch; });
  let requests = [], number, approved = false, received = [], states = [];
  const trust = await PeerDesktop.register();
  const decide = () => {
    if (number && requests.length && !approved) {
      assert.equal(number, requests[0].number);
      approved = true;
      void desktop.decide(requests[0], true);
    }
  };
  const desktop = new PeerDesktop(
    trust,
    async () => {},
    async file => { received.push(new Uint8Array(await file.arrayBuffer())); },
    value => { requests = value; decide(); },
    () => {},
    async params => ({ jobId: `job-${params.transfers.length}` }),
    async jobId => ({ jobId, state: 'completed', progressPercent: 100, stepName: 'Completed' }),
    state => states.push(state),
  );
  desktop.start(); t.after(() => desktop.stop());
  const { code } = await desktop.code();
  const qrUrl = `https://mrgrumpypug.github.io/Genie3D-Companion-Pages/#code=${code}`;
  const phone = await requestPairing('', qrUrl, 'iPad', value => { number = value; decide(); });
  assert.equal(phone.service, PEER_SERVICE);
  assert.equal((await remoteCommand(phone, { type: 'ping' })).connected, true);

  const photo1 = new Uint8Array(40000).map((_, i) => i % 251);
  const photo2 = new Uint8Array(25000).fill(99);
  const t1 = await uploadRemote(phone, new File([photo1], 'angle1.jpg', { type: 'image/jpeg' }));
  const t2 = await uploadRemote(phone, new File([photo2], 'angle2.jpg', { type: 'image/jpeg' }));
  assert.deepEqual(received, [photo1, photo2]);

  const started = await remoteCommand(phone, { type: 'start_generation', transfers: [t1.transfer, t2.transfer] });
  assert.equal(started.jobId, 'job-2');
  const status = await remoteCommand(phone, { type: 'job_status', jobId: started.jobId });
  assert.equal(status.state, 'completed');
  assert.equal(status.progressPercent, 100);
  assert.ok(states.includes('ready_to_pair'));
  assert.ok(states.includes('awaiting_approval'));
  assert.ok(states.includes('connected'));
});

test('code normalization retains TV-style uppercase format and rejects ambiguous/invalid input', () => {
  assert.equal(normalizePeerCode('abcd efgh'), 'ABCDEFGH');
  assert.throws(() => normalizePeerCode('ABCD-0000'));
  assert.equal(normalizePeerCode(createPeerCode()).length, 8);
});


test('discovery engine stays identical between desktop and phone', () => {
  assert.equal(readFileSync(new URL('../src/features/phone/peerDiscovery.ts',import.meta.url),'utf8'), readFileSync(new URL('../../Genie3D-Companion/packages/pairing-client/peerDiscovery.ts',import.meta.url),'utf8'));
});
