import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PeerDesktop } from '../src/features/phone/peerDesktop.ts';
import { DirectDesktop } from '../src/features/phone/directDesktop.ts';
import {
  CHUNK_SIZE,
  closePeerSession,
  connectDataChannel,
  createIdentity,
  getDeviceRoute,
  remoteCommand,
  uploadRemote,
} from '../src/features/phone/remoteClient.ts';
import { PEER_SERVICE } from '../src/features/phone/peerDiscovery.ts';

class MemorySocket {
  static OPEN = 1;
  static all = new Set();
  static createdCount = 0;
  readyState = 0;
  constructor() {
    MemorySocket.createdCount++;
    MemorySocket.all.add(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(text) {
    const message = JSON.parse(text);
    if (message[0] === 'REQ') {
      this.subscription = message[1];
      this.filter = message[2];
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['EOSE', this.subscription]) }));
    }
    if (message[0] === 'EVENT') {
      for (const socket of MemorySocket.all) {
        if (socket.readyState === 1 && socket.filter?.authors.includes(message[1].pubkey)) {
          queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify(['EVENT', socket.subscription, message[1]]) }));
        }
      }
    }
  }
  close() {
    this.readyState = 3;
    MemorySocket.all.delete(this);
    this.onclose?.();
  }
}

class MockDataChannel {
  readyState = 'connecting';
  label;
  onopen = null;
  onclose = null;
  onerror = null;
  onmessage = null;
  _listeners = new Map();
  _peer = null;
  _onSend = null;

  constructor(label) {
    this.label = label;
  }
  addEventListener(type, fn) {
    const set = this._listeners.get(type) || new Set();
    set.add(fn);
    this._listeners.set(type, set);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  _emit(type, evt) {
    const handler = this[`on${type}`];
    if (typeof handler === 'function') handler(evt);
    for (const fn of [...(this._listeners.get(type) || [])]) fn(evt);
  }
  _open() {
    if (this.readyState === 'open') return;
    this.readyState = 'open';
    this._emit('open', {});
  }
  send(data) {
    if (this.readyState !== 'open') throw new Error('DataChannel is not open');
    if (this._onSend) {
      const intercept = this._onSend(data, this);
      if (intercept === false) return;
    }
    queueMicrotask(() => {
      if (this._peer && this._peer.readyState === 'open') {
        this._peer._emit('message', { data });
      }
    });
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this._emit('close', {});
    if (this._peer && this._peer.readyState !== 'closed') {
      const peer = this._peer;
      queueMicrotask(() => peer.close());
    }
  }
}

function createPairedRtcMock({ onClientChannel, onDesktopChannel, failOffer = false, statsKind = 'writable_only' } = {}) {
  const peers = new Map();
  let nextId = 1;

  class MockSessionDescription {
    constructor(init) {
      this.type = init.type;
      this.sdp = init.sdp;
    }
    toJSON() {
      return { type: this.type, sdp: this.sdp };
    }
  }

  class MockPeerConnection {
    id = `pc-${nextId++}`;
    iceGatheringState = 'new';
    iceConnectionState = 'new';
    connectionState = 'new';
    localDescription = null;
    remoteDescription = null;
    sctp = { maxMessageSize: 65536 };
    ondatachannel = null;
    oniceconnectionstatechange = null;
    onconnectionstatechange = null;
    _listeners = new Map();
    _channel = null;
    _remoteId = null;

    addEventListener(type, fn) {
      const set = this._listeners.get(type) || new Set();
      set.add(fn);
      this._listeners.set(type, set);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    _emit(type, evt = {}) {
      const handler = this[`on${type}`];
      if (typeof handler === 'function') handler(evt);
      for (const fn of [...(this._listeners.get(type) || [])]) fn(evt);
    }
    createDataChannel(label) {
      const dc = new MockDataChannel(label);
      this._channel = dc;
      onClientChannel?.(dc, this);
      return dc;
    }
    async createOffer() {
      if (failOffer) throw new Error('Simulated WebRTC failure');
      return { type: 'offer', sdp: `offer-from:${this.id}` };
    }
    async createAnswer() {
      return { type: 'answer', sdp: `answer-from:${this.id}` };
    }
    async setLocalDescription(desc) {
      this.localDescription = new MockSessionDescription(desc);
      queueMicrotask(() => {
        this._emit('icecandidate', { candidate: { type: 'srflx', candidate: 'candidate:1 1 udp 1 1.2.3.4 5000 typ srflx' } });
        this.iceGatheringState = 'complete';
        this._emit('icegatheringstatechange');
      });
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
      const prefix = desc.type === 'offer' ? 'offer-from:' : 'answer-from:';
      if (typeof desc.sdp === 'string' && desc.sdp.startsWith(prefix)) {
        this._remoteId = desc.sdp.slice(prefix.length);
      }
      if (desc.type === 'answer' && this._remoteId) {
        const remote = peers.get(this._remoteId);
        if (remote && this._channel) {
          const clientDc = this._channel;
          const desktopDc = new MockDataChannel(clientDc.label);
          clientDc._peer = desktopDc;
          desktopDc._peer = clientDc;
          remote._channel = desktopDc;
          onDesktopChannel?.(desktopDc, remote);
          this.iceConnectionState = 'connected';
          this.connectionState = 'connected';
          remote.iceConnectionState = 'connected';
          remote.connectionState = 'connected';
          queueMicrotask(() => {
            remote.ondatachannel?.({ channel: desktopDc });
            desktopDc._open();
            clientDc._open();
          });
        }
      }
    }
    async getStats() {
      if (statsKind === 'relay') {
        return new Map([
          ['pair-1', { type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'loc-1', remoteCandidateId: 'rem-1' }],
          ['loc-1', { candidateType: 'relay' }],
          ['rem-1', { candidateType: 'host' }],
        ]);
      }
      // Exercise the writable-but-not-nominated candidate-pair fix in inspectRoute
      return new Map([
        ['pair-1', { type: 'candidate-pair', state: 'succeeded', nominated: false, writable: true, localCandidateId: 'loc-1', remoteCandidateId: 'rem-1' }],
        ['loc-1', { candidateType: 'host' }],
        ['rem-1', { candidateType: 'srflx' }],
      ]);
    }
    close() {
      this.iceConnectionState = 'closed';
      this.connectionState = 'closed';
      this._emit('iceconnectionstatechange');
      this._emit('connectionstatechange');
    }
    constructor() {
      peers.set(this.id, this);
    }
  }

  return { MockPeerConnection, MockSessionDescription };
}

test('cellular-only upload reuses pooled encrypted DiscoveryRoom sockets when WebRTC fails', { timeout: 10000 }, async t => {
  const originalWS = globalThis.WebSocket;
  const originalRTC = globalThis.RTCPeerConnection;
  const originalSDP = globalThis.RTCSessionDescription;
  MemorySocket.createdCount = 0;
  MemorySocket.all.clear();
  globalThis.WebSocket = MemorySocket;
  const { MockPeerConnection, MockSessionDescription } = createPairedRtcMock({ failOffer: true });
  globalThis.RTCPeerConnection = MockPeerConnection;
  globalThis.RTCSessionDescription = MockSessionDescription;
  t.after(() => {
    closePeerSession('phone-cell');
    globalThis.WebSocket = originalWS;
    globalThis.RTCPeerConnection = originalRTC;
    globalThis.RTCSessionDescription = originalSDP;
  });

  const trust = await PeerDesktop.register();
  const identity = await createIdentity();
  trust.devices['phone-cell'] = { name: 'Field Phone', publicKey: identity.publicKey };
  const received = [];
  const commandTypes = [];
  class InspectDesktop extends PeerDesktop {
    async command(device, cmd, direct = false) {
      commandTypes.push({ type: cmd.type, direct });
      return super.command(device, cmd, direct);
    }
  }
  const desktop = new InspectDesktop(
    trust,
    async () => {},
    async file => received.push(new Uint8Array(await file.arrayBuffer())),
    () => {},
    () => {},
  );
  desktop.start();
  t.after(() => desktop.stop());

  const phone = {
    service: PEER_SERVICE,
    deviceId: 'phone-cell',
    deviceToken: '',
    identity,
    desktopPublicKey: trust.identity.publicKey,
    name: 'Desktop',
  };

  // Let desktop listener finish opening its 3 relay sockets before counting upload sockets
  for (let i = 0; i < 50 && desktop.rooms.size === 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  // ~96 KiB -> 8 chunks at 12 KiB cellular chunk size + begin + finish = 10 RPCs
  const payload = new Uint8Array(96 * 1024).map((_, i) => (i * 17) % 251);
  const socketsBeforeUpload = MemorySocket.createdCount;
  await uploadRemote(phone, new File([payload], 'cellular.jpg', { type: 'image/jpeg' }));

  assert.equal(received.length, 1);
  assert.deepEqual(received[0], payload);
  const chunkCmds = commandTypes.filter(c => c.type === 'chunk');
  assert.equal(chunkCmds.length, 8);
  assert.ok(chunkCmds.every(c => c.direct === false));
  // One pooled DiscoveryRoom = 3 sockets for the entire multi-chunk upload
  assert.equal(MemorySocket.createdCount - socketsBeforeUpload, 3);
  assert.ok(MemorySocket.all.size <= 3, 'client pooled tunnel closes after upload completes');

  desktop.stop();
  assert.equal(MemorySocket.all.size, 0);
});

test('Wi-Fi DataChannel direct_p2p transitions PeerDesktop connecting -> connected and closes immediately on disconnect', { timeout: 10000 }, async t => {
  const originalWS = globalThis.WebSocket;
  const originalRTC = globalThis.RTCPeerConnection;
  const originalSDP = globalThis.RTCSessionDescription;
  MemorySocket.createdCount = 0;
  MemorySocket.all.clear();
  globalThis.WebSocket = MemorySocket;

  let clientDc = null;
  const { MockPeerConnection, MockSessionDescription } = createPairedRtcMock({
    onClientChannel: dc => { clientDc = dc; },
    statsKind: 'writable_only',
  });
  globalThis.RTCPeerConnection = MockPeerConnection;
  globalThis.RTCSessionDescription = MockSessionDescription;
  t.after(() => {
    closePeerSession('phone-wifi');
    globalThis.WebSocket = originalWS;
    globalThis.RTCPeerConnection = originalRTC;
    globalThis.RTCSessionDescription = originalSDP;
  });

  const trust = await PeerDesktop.register();
  const identity = await createIdentity();
  trust.devices['phone-wifi'] = { name: 'Studio Phone', publicKey: identity.publicKey };
  const states = [];
  const received = [];
  const desktop = new PeerDesktop(
    trust,
    async () => {},
    async file => received.push(new Uint8Array(await file.arrayBuffer())),
    () => {},
    () => {},
    undefined,
    undefined,
    state => states.push(state),
  );
  desktop.start();
  t.after(() => desktop.stop());
  assert.equal(states[0], 'connecting');

  const phone = {
    service: PEER_SERVICE,
    deviceId: 'phone-wifi',
    deviceToken: '',
    identity,
    desktopPublicKey: trust.identity.publicKey,
    name: 'Desktop',
  };

  const dc = await connectDataChannel(phone, 5000);
  assert.ok(dc);
  assert.equal(getDeviceRoute(phone.deviceId), 'direct_p2p');

  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(desktop.connectionState, 'connected');
  assert.ok(states.includes('connecting'));
  assert.ok(states.includes('connected'));

  const data = new Uint8Array(40 * 1024).map((_, i) => i % 253);
  await uploadRemote(phone, new File([data], 'wifi.png', { type: 'image/png' }));
  assert.deepEqual(received, [data]);

  clientDc.close();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(desktop.connectionState, 'ready_to_pair');
});

test('mid-upload Wi-Fi -> cellular handoff recovers lost chunk ACK, adapts chunk size, and deduplicates lost finish ACK', { timeout: 15000 }, async t => {
  const originalWS = globalThis.WebSocket;
  const originalRTC = globalThis.RTCPeerConnection;
  const originalSDP = globalThis.RTCSessionDescription;
  MemorySocket.createdCount = 0;
  MemorySocket.all.clear();
  globalThis.WebSocket = MemorySocket;

  let desktopDc = null;
  let clientChunkCount = 0;
  const { MockPeerConnection, MockSessionDescription } = createPairedRtcMock({
    onDesktopChannel: dc => {
      desktopDc = dc;
      // Drop the 2nd DataChannel chunk reply AFTER desktop receives & applies it, and close the channel
      const origSend = dc.send.bind(dc);
      dc.send = data => {
        clientChunkCount++;
        // Message 1 is begin response, message 2 is chunk 1 response, message 3 is chunk 2 response
        if (clientChunkCount === 3) {
          dc.close();
          return;
        }
        origSend(data);
      };
    },
  });
  globalThis.RTCPeerConnection = MockPeerConnection;
  globalThis.RTCSessionDescription = MockSessionDescription;
  t.after(() => {
    closePeerSession('phone-handoff');
    globalThis.WebSocket = originalWS;
    globalThis.RTCPeerConnection = originalRTC;
    globalThis.RTCSessionDescription = originalSDP;
  });

  const trust = await PeerDesktop.register();
  const identity = await createIdentity();
  trust.devices['phone-handoff'] = { name: 'Handoff Phone', publicKey: identity.publicKey };

  const chunkObservations = [];
  let finishAttempts = 0;
  const received = [];
  let allowFinishReply = false;

  class HandoffDesktop extends PeerDesktop {
    async handle(device, id, payload, direct = false) {
      const reply = await super.handle(device, id, payload, direct);
      return reply;
    }
    async command(device, cmd, direct = false) {
      if (cmd.type === 'chunk') {
        const rawLen = Buffer.from(cmd.bytes, 'base64').length;
        chunkObservations.push({ offset: cmd.offset, size: rawLen, direct });
      }
      if (cmd.type === 'finish') {
        finishAttempts++;
      }
      return super.command(device, cmd, direct);
    }
  }

  const desktop = new HandoffDesktop(
    trust,
    async () => {},
    async file => received.push(new Uint8Array(await file.arrayBuffer())),
    () => {},
    () => {},
  );
  desktop.start();
  t.after(() => desktop.stop());

  // Drop the FIRST finish reply over DiscoveryRoom after desktop intake succeeds
  const origListenSend = () => {
    const room = desktop.rooms.get('phone-handoff');
    if (room && !room._wrappedForFinishDrop) {
      room._wrappedForFinishDrop = true;
      const origRoomSend = room.send.bind(room);
      let droppedFirstFinish = false;
      room.send = async msg => {
        if (!allowFinishReply && !droppedFirstFinish && finishAttempts === 1 && msg?.type === 'answer' && typeof msg?.sdp?.rpc === 'string') {
          droppedFirstFinish = true;
          allowFinishReply = true;
          return;
        }
        return origRoomSend(msg);
      };
    }
  };

  // Prevent DataChannel from re-establishing after Wi-Fi drops so the rest of the transfer finishes over cellular
  let dropWifiNext = false;
  const OrigMockPC = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = class extends OrigMockPC {
    async createOffer() {
      if (dropWifiNext) throw new Error('Wi-Fi unavailable after handoff');
      dropWifiNext = true;
      return super.createOffer();
    }
  };

  const phone = {
    service: PEER_SERVICE,
    deviceId: 'phone-handoff',
    deviceToken: '',
    identity,
    desktopPublicKey: trust.identity.publicKey,
    name: 'Desktop',
  };

  // Wait for desktop listener room to open, then wrap its send to drop the first finish ACK
  for (let i = 0; i < 50 && desktop.rooms.size === 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  origListenSend();

  // 70 KiB file:
  // Chunk 1 (offset 0, 16384B) via DataChannel -> ACKed
  // Chunk 2 (offset 16384, 16384B) via DataChannel -> desktop advances to 32768, reply dropped & DC closes
  // Client resumes via begin() -> offset=32768, switches to cellular DiscoveryRoom (12288B chunks)
  // Finish #1 -> intake runs ONCE, ACK dropped -> Finish #2 -> recovered cleanly
  const fileBytes = new Uint8Array(70 * 1024).map((_, i) => (i * 31) % 251);
  assert.equal(desktopDc, null);
  const uploadPromise = uploadRemote(phone, new File([fileBytes], 'handoff.jpg', { type: 'image/jpeg' }), undefined, {
    transferId: 'handoff-tx-1',
  });

  const result = await uploadPromise;
  assert.equal(result.transfer, 'handoff-tx-1');
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], fileBytes);

  // Verify dynamic chunk-size switch: started at CHUNK_SIZE (16 KiB) on DataChannel, switched to 12 KiB on cellular
  assert.ok(chunkObservations.some(c => c.direct === true && c.size === CHUNK_SIZE), 'initial chunks use 16 KiB DataChannel');
  assert.ok(chunkObservations.some(c => c.direct === false && c.size === 12 * 1024), 'cellular fallback adapts to 12 KiB chunks');
  assert.ok(chunkObservations.some(c => c.offset === 32768), 'resumed directly at offset 32768 after lost ACK');
});

test('lost finish ACK retries and treats already-submitted replay as success without duplicate onFile intake', { timeout: 10000 }, async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const trust = await DirectDesktop.register('https://pc.example:5393');
  const received = [];
  let pending = [];
  const engine = new DirectDesktop(
    trust,
    async () => {},
    async file => received.push(new Uint8Array(await file.arrayBuffer())),
    items => { pending = items; },
    () => {},
  );
  engine.start();
  t.after(() => engine.stop());

  let dropFirstFinishAck = true;
  let finishCalls = 0;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    try {
      const res = await engine.dispatch(body);
      if (body.op === 'command') {
        finishCalls++;
      }
      return Response.json(res);
    } catch (error) {
      return Response.json({ error: error.message }, { status: 400 });
    }
  };

  // Pair directly
  const { code } = await engine.code();
  const phoneIdentity = await createIdentity();
  const pairRes = await engine.dispatch({ op: 'pair', code, name: 'Test Phone', publicKey: phoneIdentity.publicKey });
  await engine.decide({
    id: pairRes.requestId,
    name: 'Test Phone',
    publicKey: phoneIdentity.publicKey,
    number: '000000',
    expiresAt: pairRes.expiresAt,
  }, true);
  assert.equal(pending.length, 0);

  const phone = {
    service: trust.service,
    deviceId: pairRes.requestId,
    deviceToken: '',
    identity: phoneIdentity,
    desktopPublicKey: trust.identity.publicKey,
    name: 'Desktop',
  };

  // Intercept engine.command to know when finish #1 runs and drop its HTTP response
  const origCommand = engine.command.bind(engine);
  let sawFirstFinish = false;
  engine.command = async (device, cmd, direct) => {
    const out = await origCommand(device, cmd, direct);
    if (cmd.type === 'finish' && dropFirstFinishAck) {
      dropFirstFinishAck = false;
      sawFirstFinish = true;
    }
    return out;
  };
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const res = await baseFetch(url, init);
    if (sawFirstFinish) {
      sawFirstFinish = false;
      throw new TypeError('Simulated dropped finish ACK');
    }
    return res;
  };

  const payload = new Uint8Array(10000).map((_, i) => i % 251);
  const res = await uploadRemote(phone, new File([payload], 'finish-ack.jpg', { type: 'image/jpeg' }), undefined, {
    transferId: 'tx-finish-ack',
  });
  assert.equal(res.transfer, 'tx-finish-ack');
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], payload);
  assert.ok(finishCalls >= 4);
});

test('PeerDesktop and DirectDesktop deduplicate same-name devices on new approval without deleting on start()', async t => {
  const originalWS = globalThis.WebSocket;
  globalThis.WebSocket = MemorySocket;
  t.after(() => { globalThis.WebSocket = originalWS; });

  const oldPhone = await createIdentity();
  const newPhone = await createIdentity();
  const otherPhone = await createIdentity();

  const peerTrust = await PeerDesktop.register();
  peerTrust.devices['old-id'] = { name: 'My iPhone', publicKey: oldPhone.publicKey };
  peerTrust.devices['other-id'] = { name: 'Work iPad', publicKey: otherPhone.publicKey };

  let savedPeer = null;
  const peerDesktop = new PeerDesktop(
    peerTrust,
    async value => { savedPeer = structuredClone(value); },
    async () => {},
    () => {},
    () => {},
  );
  peerDesktop.start();
  t.after(() => peerDesktop.stop());
  // Must NOT delete existing devices on start()
  assert.equal(Object.keys(peerDesktop.trust.devices).length, 2);

  await peerDesktop.code();
  // Simulate pending approval from same-named phone with different casing/whitespace
  peerDesktop.pending.set('new-id', {
    id: 'new-id',
    name: ' my iphone ',
    publicKey: newPhone.publicKey,
    number: '123456',
    expiresAt: Date.now() + 60000,
  });
  await peerDesktop.decide({
    id: 'new-id',
    name: ' my iphone ',
    publicKey: newPhone.publicKey,
    number: '123456',
    expiresAt: Date.now() + 60000,
  }, true);

  assert.equal(peerDesktop.trust.devices['old-id'], undefined);
  assert.ok(peerDesktop.trust.devices['new-id']);
  assert.ok(peerDesktop.trust.devices['other-id']);
  assert.equal(Object.keys(savedPeer.devices).length, 2);

  const directTrust = await DirectDesktop.register('https://pc.example');
  directTrust.devices['old-direct'] = { name: 'Pixel 9', publicKey: oldPhone.publicKey };
  const directDesktop = new DirectDesktop(directTrust, async () => {}, async () => {}, () => {}, () => {});
  directDesktop.start();
  t.after(() => directDesktop.stop());
  assert.equal(Object.keys(directDesktop.trust.devices).length, 1);
  const { code } = await directDesktop.code();
  const pairRes = await directDesktop.dispatch({ op: 'pair', code, name: 'pixel 9', publicKey: newPhone.publicKey });
  await directDesktop.decide({
    id: pairRes.requestId,
    name: 'pixel 9',
    publicKey: newPhone.publicKey,
    number: '000000',
    expiresAt: pairRes.expiresAt,
  }, true);
  assert.equal(directDesktop.trust.devices['old-direct'], undefined);
  assert.ok(directDesktop.trust.devices[pairRes.requestId]);
});
