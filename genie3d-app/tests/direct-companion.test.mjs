import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DirectDesktop } from '../src/features/phone/directDesktop.ts';
import { directInvitation, directAddress, formatDirectInvitation } from '../src/features/phone/directProtocol.ts';
import { requestPairing, remoteCommand, uploadRemote, createIdentity, encrypt, decrypt, safetyNumber, getDeviceRoute } from '../src/features/phone/remoteClient.ts';

test('direct invitation requires an address, keeps key pin, rejects URL credentials/plaintext/path/query', () => {
  assert.throws(() => directInvitation('ABCD-EFGH'), /address/);
  for (const value of ['http://pc', 'https://user@pc', 'https://pc/path', 'https://pc/?x=1', 'https://pc/#x']) assert.throws(() => directAddress(value));
  assert.equal(directAddress('https://[2001:db8::1]:5393'), 'https://[2001:db8::1]:5393');
  assert.equal(directInvitation('https://pc.example ABCD-EFGH').service, 'direct:https://pc.example');
  const parsed = directInvitation('https://app.example/#address=https%3A%2F%2Fpc.example&code=ABCD-EFGH');
  assert.deepEqual(parsed, { service: 'direct:https://pc.example', code: 'ABCDEFGH', publicKey: '' });
});

test('a changed QR identity or cancelled session never becomes paired; approval-save failure leaves no trust', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const trust = await DirectDesktop.register('https://pc.example'), attacker = await createIdentity();
  let pending;
  const engine = new DirectDesktop(trust, async () => { throw new Error('Disk full'); }, async () => {}, items => { pending = items; }, () => {});
  engine.start(); t.after(() => engine.stop());
  globalThis.fetch = async (_url, init) => {
    try { return Response.json(await engine.dispatch(JSON.parse(init.body))); }
    catch (error) { return Response.json({ error: error.message }, { status: 400 }); }
  };
  const { code } = await engine.code();
  const link = 'https://app.example/#' + new URLSearchParams({ address: 'https://pc.example', code, key: attacker.publicKey });
  await assert.rejects(requestPairing('', link, 'Phone', () => assert.fail('Changed QR key cannot show SAS')), /identity does not match/);
  assert.equal(pending.length, 0); assert.equal(Object.keys(trust.devices).length, 0);
  const controller = new AbortController();
  await assert.rejects(requestPairing('direct:https://pc.example', code, 'Phone', () => controller.abort(), controller.signal), { name: 'AbortError' });
  assert.equal(pending.length, 0);
  const phone = await createIdentity();
  await engine.dispatch({ op: 'pair', code, name: 'Phone', publicKey: phone.publicKey });
  await assert.rejects(engine.decide(pending[0], true), /Disk full/);
  assert.equal(Object.keys(trust.devices).length, 0);
});

test('direct session verifies SAS and encrypted ping, transfers exact multi-photo bytes, executes one job, reconnects and revokes without any third-party request', async t => {
  const originalFetch = globalThis.fetch, originalRTC = globalThis.RTCPeerConnection, originalWS = globalThis.WebSocket;
  t.after(() => { globalThis.fetch = originalFetch; globalThis.RTCPeerConnection = originalRTC; globalThis.WebSocket = originalWS; });
  globalThis.RTCPeerConnection = class { constructor() { assert.fail('Direct HTTPS cannot use STUN/WebRTC'); } };
  globalThis.WebSocket = class { constructor() { assert.fail('Direct mode cannot use discovery'); } };
  const trust = await DirectDesktop.register('https://pc.example:5393');
  let pending = [], saved = 0, starts = 0, number, received = [];
  let engine = new DirectDesktop(trust, async () => { saved++; }, async (file) => received.push(new Uint8Array(await file.arrayBuffer())), items => { pending = items; }, () => {}, async () => ({ jobId: `job-${++starts}` }), async id => ({ jobId: id, state: 'running', progressPercent: 37.5 }));
  t.after(() => engine.stop()); engine.start();
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://pc.example:5393/companion/v1');
    assert.equal(init.redirect, 'error'); assert.equal(init.credentials, 'omit');
    try { return Response.json(await engine.dispatch(JSON.parse(init.body))); }
    catch (error) { return Response.json({ error: error.message }, { status: 400 }); }
  };
  const { code } = await engine.code();
  const link = 'https://app.example/#' + new URLSearchParams({ address: 'https://pc.example:5393', code, key: trust.identity.publicKey });
  const pairing = requestPairing('', link, 'Tablet', value => { number = value; });
  while (!pending.length || !number) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(number, pending[0].number); assert.equal(pending[0].token, undefined);
  assert.equal(Object.keys(trust.devices).length, 0);
  await engine.decide(pending[0], true);
  const phone = await pairing;
  assert.equal(getDeviceRoute(phone.deviceId), 'direct_https'); assert.ok(saved);
  const files = [new Uint8Array(600000).map((_, i) => i % 251), new Uint8Array(450000).fill(37)];
  const transfers = [];
  for (const [i, bytes] of files.entries()) transfers.push((await uploadRemote(phone, new File([bytes], `${i}.png`, { type: 'image/png' }))).transfer);
  assert.deepEqual(received, files);
  const job = await remoteCommand(phone, { type: 'start_generation', transfers });
  assert.equal(job.jobId, 'job-1'); assert.equal(starts, 1);
  assert.equal((await remoteCommand(phone, { type: 'job_status', jobId: job.jobId })).progressPercent, 37.5);
  const id = 'same-command', payload = await encrypt(phone.identity, phone.desktopPublicKey, phone.deviceId, id, 'request', { type: 'start_generation', sentAt: Date.now() });
  const replies = await Promise.all([1, 2].map(() => engine.dispatch({ op: 'command', device: phone.deviceId, id, payload })));
  assert.deepEqual(replies[0], replies[1]); assert.equal(starts, 2);
  engine.stop(); engine = new DirectDesktop(trust, async () => {}, async () => {}, () => {}, () => {}); engine.start();
  assert.equal((await remoteCommand(phone, { type: 'ping' })).connected, true);
  await engine.revoke(phone.deviceId);
  await assert.rejects(remoteCommand(phone, { type: 'ping' }), /trusted/);
});

test('direct approval is pinned, cancel/expiry/refresh/revoke are enforced, unauthenticated commands fail', async t => {
  const trust = await DirectDesktop.register('https://pc.example');
  let pending;
  const engine = new DirectDesktop(trust, async () => {}, async () => {}, items => { pending = items; }, () => {});
  engine.start(); t.after(() => engine.stop());
  const { code } = await engine.code(), phone = await createIdentity();
  await assert.rejects(engine.dispatch({ op: 'pair', code: 'ZZZZ-ZZZZ', name: 'Phone', publicKey: phone.publicKey }), /Invalid/);
  const request = await engine.dispatch({ op: 'pair', code, name: 'Phone', publicKey: phone.publicKey });
  assert.equal(await safetyNumber(phone, trust.identity.publicKey, request.requestId), pending[0].number);
  await assert.rejects(engine.dispatch({ op: 'status', id: request.requestId, token: 'wrong' }), /expired/);
  const old = pending[0]; await engine.code(); await assert.rejects(engine.decide(old, true), /expired/);
  await assert.rejects(engine.dispatch({ op: 'command', device: request.requestId, id: 'abc', payload: 'bad' }), /trusted/);
  const fresh = await engine.code();
  const next = await engine.dispatch({ op: 'pair', code: fresh.code, name: 'Phone', publicKey: phone.publicKey });
  await engine.dispatch({ op: 'cancel', id: next.requestId, token: next.token }); assert.equal(pending.length, 0);
});

test('default client refuses code-only and saved relay records before opening a network; shared direct sources remain identical', async t => {
  const fetch = globalThis.fetch, ws = globalThis.WebSocket;
  globalThis.fetch = () => assert.fail('No network expected'); globalThis.WebSocket = class { constructor() { assert.fail('No relay expected'); } };
  t.after(() => { globalThis.fetch = fetch; globalThis.WebSocket = ws; });
  await assert.rejects(requestPairing('', 'ABCD-EFGH', 'Phone', () => {}), /address/);
  await assert.rejects(remoteCommand({ service: 'peer://genie3d-v1' }, { type: 'ping' }), /disabled/);
  for (const name of ['directProtocol.ts', 'client.ts']) {
    const desktop = name === 'client.ts' ? 'remoteClient.ts' : name;
    const appSource = await readFile(new URL(`../src/features/phone/${desktop}`, import.meta.url), 'utf8');
    const companionSource = await readFile(new URL(`../../Genie3D-Companion/packages/pairing-client/${name}`, import.meta.url), 'utf8');
    assert.equal(appSource.replaceAll('\r\n', '\n'), companionSource.replaceAll('\r\n', '\n'));
  }
});

test('versioned QR invitation pins TLS certificate, native pinned HTTPS bridge re-pairs known computer by code, and DirectDesktop tracks connection states', async t => {
  const originalFetch = globalThis.fetch, originalNative = globalThis.genieNativeHttps;
  t.after(() => { globalThis.fetch = originalFetch; globalThis.genieNativeHttps = originalNative; });
  const tlsPin = '09'.repeat(32);
  const states = [];
  const trust = await DirectDesktop.register('https://198.51.100.7:5393');
  let pending = [];
  const engine = new DirectDesktop(
    trust,
    async () => {},
    async () => {},
    items => { pending = items; },
    () => {},
    undefined,
    undefined,
    state => states.push(state)
  );
  t.after(() => engine.stop());
  engine.start();
  const { code } = await engine.code();
  const qr = formatDirectInvitation('https://pair.genie3d.local/', {
    address: trust.service,
    code,
    publicKey: trust.identity.publicKey,
    tlsPin,
  });
  const parsed = directInvitation(qr);
  assert.equal(parsed.service, 'direct:https://198.51.100.7:5393');
  assert.equal(parsed.publicKey, trust.identity.publicKey);
  assert.equal(parsed.tlsPin, tlsPin);

  // Without native pinned HTTPS bridge, browser rejects a self-signed TLS pin requirement honestly
  delete globalThis.genieNativeHttps;
  await assert.rejects(requestPairing('', qr, 'Phone', () => {}), /native certificate verification/);

  // With native pinned HTTPS bridge, TLS pin is enforced on every request and code-only re-pairing works for known computer
  const seenPins = [];
  globalThis.fetch = () => assert.fail('Pinned TLS must use genieNativeHttps bridge, not unpinned fetch');
  globalThis.genieNativeHttps = async (url, pin, body) => {
    assert.equal(url, 'https://198.51.100.7:5393/companion/v1');
    seenPins.push(pin);
    if (pin !== tlsPin) throw new Error('Desktop TLS certificate pin did not match.');
    return await engine.dispatch(body);
  };

  let firstSas = '';
  const firstPair = requestPairing('', qr, 'iPhone', n => { firstSas = n; });
  while (!pending.length || !firstSas) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(engine.connectionState, 'awaiting_approval');
  await engine.decide(pending[0], true);
  const record1 = await firstPair;
  assert.equal(record1.tlsPin, tlsPin);
  assert.equal(engine.connectionState, 'connected');
  assert.ok(seenPins.length >= 3 && seenPins.every(p => p === tlsPin));

  // Code-only re-pairing on a known computer without re-scanning QR or typing IP address
  const secondCode = (await engine.code()).code;
  const known = { service: record1.service, desktopPublicKey: record1.desktopPublicKey, tlsPin: record1.tlsPin };
  let secondSas = '';
  const secondPair = requestPairing('', secondCode, 'iPhone', n => { secondSas = n; }, undefined, known);
  while (!pending.length || !secondSas) await new Promise(resolve => setTimeout(resolve, 5));
  await engine.decide(pending[0], true);
  const record2 = await secondPair;
  assert.equal(record2.service, 'direct:https://198.51.100.7:5393');
  assert.equal(record2.tlsPin, tlsPin);

  assert.ok(states.includes('ready_to_pair'));
  assert.ok(states.includes('awaiting_approval'));
  assert.ok(states.includes('connecting'));
  assert.ok(states.includes('connected'));
});
