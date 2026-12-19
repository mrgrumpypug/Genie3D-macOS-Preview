import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPairingService } from '../../Genie3D-Companion/services/rendezvous/src/pairing-server.mjs';
import { RemoteDesktop } from '../src/features/phone/remoteDesktop.ts';
import { api, createIdentity, decrypt, encrypt, requestPairing, safetyNumber, uploadRemote, remoteCommand } from '../src/features/phone/remoteClient.ts';

test('shared desktop/PWA crypto implementation remains identical', () => {
  assert.equal(readFileSync(new URL('../src/features/phone/remoteClient.ts', import.meta.url), 'utf8'), readFileSync(new URL('../../Genie3D-Companion/packages/pairing-client/client.ts', import.meta.url), 'utf8'));
});
test('ECDH safety numbers agree; ciphertext rejects a changed peer, message ID, direction, and tampering', async () => {
  const a = await createIdentity(), b = await createIdentity(), attacker = await createIdentity();
  const id = 'test-device', message = 'test-message';
  assert.equal(await safetyNumber(a, b.publicKey, id), await safetyNumber(b, a.publicKey, id));
  const payload = await encrypt(a, b.publicKey, id, message, 'request', { secret: 'photo-only-on-endpoints' });
  assert.deepEqual(await decrypt(b, a.publicKey, id, message, 'request', payload), { secret: 'photo-only-on-endpoints' });
  await assert.rejects(decrypt(b, attacker.publicKey, id, message, 'request', payload));
  await assert.rejects(decrypt(b, a.publicKey, id, 'other-message', 'request', payload));
  await assert.rejects(decrypt(b, a.publicKey, id, message, 'response', payload));
  const bytes = Buffer.from(payload, 'base64'); bytes[15] ^= 1;
  await assert.rejects(decrypt(b, a.publicKey, id, message, 'request', bytes.toString('base64')));
});
test('actual service + desktop + mobile pair, approve, transfer multi-chunk bytes exactly once, reconnect and revoke', { timeout: 40000 }, async t => {
  const server = createPairingService();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const service = `http://127.0.0.1:${server.address().port}`;
  let desktop; let mobileNumber; let saved; const files = []; const errors = [];
  t.after(async () => { desktop?.stop(); await new Promise(resolve => server.close(resolve)); });
  const trust = await RemoteDesktop.register(service);
  desktop = new RemoteDesktop(trust, async value => { saved = structuredClone(value); }, async file => { files.push(file); }, requests => {
    for (const request of requests) {
      assert.equal(request.number, mobileNumber);
      void desktop.decide(request, true).catch(error => errors.push(error));
    }
  }, error => { if (error) errors.push(error); });
  const code = await desktop.code(); desktop.start();
  const mobile = await requestPairing(service, code.code.toLowerCase().replace('-', ' '), 'Test Phone', number => { mobileNumber = number; });
  assert.ok(saved.devices[mobile.deviceId]);
  const bytes = crypto.getRandomValues(new Uint8Array(65536));
  const data = new Uint8Array(450000); for (let offset = 0; offset < data.length; offset += bytes.length) data.set(bytes.subarray(0, Math.min(bytes.length, data.length - offset)), offset);
  await uploadRemote(mobile, new File([data], 'private-photo.png', { type: 'image/png' }));
  assert.equal(files.length, 1); assert.deepEqual(new Uint8Array(await files[0].arrayBuffer()), data);
  await uploadRemote(mobile, new File([new Uint8Array([5, 6, 7])], 'second.png', { type: 'image/png' }));
  assert.deepEqual(new Uint8Array(await files[1].arrayBuffer()), new Uint8Array([5, 6, 7]));
  desktop.stop();
  desktop = new RemoteDesktop(saved, async value => { saved = structuredClone(value); }, async file => { files.push(file); }, () => {}, () => {});
  desktop.start();
  assert.equal((await remoteCommand(mobile, { type: 'ping' })).connected, true);
  await desktop.revoke(mobile.deviceId);
  await assert.rejects(api(service, `/v2/devices/${mobile.deviceId}/status`, mobile.deviceToken), /Unauthorized/);
  assert.equal(files.length, 2); assert.deepEqual(errors, []);
});

test('receiver bounds, checksum, timestamps and durable replay guard prevent repeated intake', async () => {
  const identity = await createIdentity(), phone = await createIdentity(); const id = 'phone';
  const trust = { service: 'http://localhost:8787', desktopId: 'desktop', desktopToken: 'secret', identity, devices: { [id]: { name: 'Phone', publicKey: phone.publicKey } } };
  const files = [];
  const desktop = new RemoteDesktop(trust, async () => {}, async file => files.push(file), () => {}, () => {});
  const send = value => desktop.command(id, { ...value, sentAt: Date.now() });
  // TypeScript private is erased; exercise the actual intake state machine without allocating huge images.
  await assert.rejects(send({ type: 'begin', transfer: 'a', name: 'a.png', mime: 'image/png', size: 33554433, digest: 'x'.repeat(43) + '=' }));
  await assert.rejects(desktop.command(id, { type: 'ping', sentAt: Date.now() - 180000 }), /expired/);
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new Uint8Array([1, 2]))).toString('base64');
  await send({ type: 'begin', transfer: 'a', name: 'a.png', mime: 'image/png', size: 2, digest });
  await assert.rejects(send({ type: 'chunk', transfer: 'a', offset: 1, bytes: 'AQI=' }));
  await send({ type: 'chunk', transfer: 'a', offset: 0, bytes: 'AgE=' });
  await assert.rejects(send({ type: 'finish', transfer: 'a' }), /checksum/);
  assert.equal(files.length, 0);
  assert.equal(desktop.transfers.size, 0);
  await send({ type: 'begin', transfer: 'b', name: '../a.png', mime: 'image/png', size: 2, digest });
  await send({ type: 'chunk', transfer: 'b', offset: 0, bytes: 'AQI=' });
  await send({ type: 'finish', transfer: 'b' });
  assert.equal(files.length, 1); assert.ok(!files[0].name.includes('/'));
  const restarted = new RemoteDesktop(structuredClone(trust), async () => {}, async file => files.push(file), () => {}, () => {});
  const replay = value => restarted.command(id, { ...value, sentAt: Date.now() });
  await replay({ type: 'begin', transfer: 'b', name: 'a.png', mime: 'image/png', size: 2, digest });
  await replay({ type: 'chunk', transfer: 'b', offset: 0, bytes: 'AQI=' });
  await assert.rejects(replay({ type: 'finish', transfer: 'b' }), /already submitted/);
  assert.equal(files.length, 1);
});

test('cancelling phone pairing removes the pending request before desktop approval', async t => {
  const server = createPairingService();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const service = `http://127.0.0.1:${server.address().port}`;
  const trust = await RemoteDesktop.register(service);
  const desktop = new RemoteDesktop(trust, async () => {}, async () => {}, () => {}, () => {});
  const { code } = await desktop.code();
  const cancellation = new AbortController();
  await assert.rejects(requestPairing(service, code, 'Cancelled Phone', () => cancellation.abort(), cancellation.signal), { name: 'AbortError' });
  assert.deepEqual(await api(service, `/v2/desktops/${trust.desktopId}/requests`, trust.desktopToken), []);
});

test('an interrupted approval preserves the pinned key; failed remote revocation is persisted and retried', async () => {
  const identity = await createIdentity(), peer = await createIdentity();
  const trust = { service: 'http://localhost:8787', desktopId: 'desktop', desktopToken: 'secret', identity, devices: {} };
  let saved;
  const desktop = new RemoteDesktop(trust, async value => { saved = structuredClone(value); }, async () => {}, () => {}, () => {});
  desktop.request = async () => { throw new TypeError('Connection lost after server committed.'); };
  const pending = { id: 'phone', name: 'Phone', publicKey: peer.publicKey, number: '123456', expiresAt: Date.now() + 10000 };
  await assert.rejects(desktop.decide(pending, true));
  assert.equal(saved.devices.phone.publicKey, peer.publicKey);
  await assert.rejects(desktop.revoke('phone'));
  assert.deepEqual(saved.devices, {}); assert.deepEqual(saved.revocations, ['phone']);
  const resumed = new RemoteDesktop(saved, async value => { saved = structuredClone(value); }, async () => {}, () => {}, () => {});
  const calls = [];
  resumed.request = async (path, _body, method) => { calls.push([path, method]); return []; };
  await resumed.poll(); resumed.stop();
  assert.ok(calls.some(([path, method]) => path === '/devices/phone' && method === 'DELETE'));
  assert.deepEqual(saved.revocations, []);
});
