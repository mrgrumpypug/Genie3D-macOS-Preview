import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RemoteGeneration } from '../src/features/phone/remoteGeneration.ts';
import { RemoteDesktop } from '../src/features/phone/remoteDesktop.ts';
import { createIdentity, encrypt, decrypt } from '../src/features/phone/remoteClient.ts';

test('real adapter submits selected phone photos and reports only backend SSE progress/completion', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let sent;
  let stream;
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/reconstruct')) { sent = init.body; return Response.json({ job_id: 'real-job' }); }
    assert.equal(url, 'http://127.0.0.1:8765/status/real-job');
    return new Response(new ReadableStream({ start(controller) { stream = controller; } }));
  };
  const adapter = new RemoteGeneration(); t.after(() => adapter.stop());
  adapter.remember('phone', 'one', new File(['first'], 'one.png', { type: 'image/png' }));
  adapter.remember('phone', 'two', new File(['second'], 'two.png', { type: 'image/png' }));
  await assert.rejects(adapter.start('other-phone', { transfers: ['one'] }), /unavailable/);
  await assert.rejects(adapter.start('phone', { transfers: ['one', 'one'] }), /only once/);
  const { jobId } = await adapter.start('phone', { transfers: ['one', 'two'] });
  assert.equal(jobId, 'real-job');
  assert.deepEqual(await Promise.all(sent.getAll('images').map(file => file.text())), ['first', 'second']);
  assert.equal(adapter.status('phone', jobId).progressPercent, 0);
  assert.throws(() => adapter.status('other-phone', jobId), /unavailable/);
  stream.enqueue(new TextEncoder().encode('data: {"progress":0.375,"done":false}\n\n'));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(adapter.status('phone', jobId).progressPercent, 37.5);
  stream.enqueue(new TextEncoder().encode('data: {"progress":1,"done":false}\n\n'));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(adapter.status('phone', jobId).state, 'running');
  stream.enqueue(new TextEncoder().encode('data: {"progress":1,"done":true,"error":null}\n\n'));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(adapter.status('phone', jobId).state, 'completed');
  adapter.forget('phone');
  assert.throws(() => adapter.status('phone', jobId), /unavailable/);
});

test('both encrypted transports share one execution/reply; revoked peers and absent generation are rejected', async () => {
  const desktopKey = await createIdentity(), phone = await createIdentity();
  let starts = 0;
  const trust = { service: 'http://localhost', desktopId: 'desktop', desktopToken: 'secret', identity: desktopKey,
    devices: { phone: { name: 'Phone', publicKey: phone.publicKey } } };
  const desktop = new RemoteDesktop(trust, async () => {}, async () => {}, () => {}, () => {}, async (_value, device) => {
    assert.equal(device, 'phone'); starts++; await new Promise(resolve => setTimeout(resolve, 5)); return { jobId: 'actual-job' };
  });
  const message = await encrypt(phone, desktopKey.publicKey, 'phone', 'message', 'request', { type: 'start_generation', sentAt: Date.now(), transfers: ['one'] });
  const replies = await Promise.all([desktop.handle('phone', 'message', message), desktop.handle('phone', 'message', message)]);
  assert.equal(replies[0], replies[1]); assert.equal(starts, 1);
  assert.deepEqual(await decrypt(phone, desktopKey.publicKey, 'phone', 'message', 'response', replies[0]), { jobId: 'actual-job' });
  delete trust.devices.phone;
  await assert.rejects(desktop.handle('phone', 'message', message), /no longer trusted/);
  desktop.stop();
  const noGeneration = new RemoteDesktop(trust, async () => {}, async () => {}, () => {}, () => {});
  await assert.rejects(noGeneration.command('phone', { type: 'start_generation', sentAt: Date.now() }), /unavailable/);
  await assert.rejects(noGeneration.command('phone', { type: 'job_status', sentAt: Date.now() }), /unavailable/);
});
