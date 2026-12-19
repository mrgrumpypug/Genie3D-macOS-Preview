import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { build } from '../../Genie3D-Companion/apps/pwa/node_modules/esbuild/lib/main.js';
import { CompanionWorkspace, WORKSPACE_RELAY_JSON_MAX_BYTES } from '../src/features/phone/workspaceDesktop.ts';
import { PeerDesktop } from '../src/features/phone/peerDesktop.ts';
import { PEER_SERVICE } from '../src/features/phone/peerDiscovery.ts';
import { createIdentity, remoteCommand } from '../src/features/phone/remoteClient.ts';
import {
  DEFAULT_PREVIEW_EDIT_STATE,
  PREVIEW_3D_DC_CHUNK_BYTES,
  PREVIEW_3D_MAX_BYTES,
  PREVIEW_3D_RELAY_CHUNK_BYTES,
  parsePreviewEditPayload,
  validatePreview3DMetadata,
} from '../src/features/phone/workspaceProtocol.ts';
import { buildCompactPreview3d, countGlbTrianglesFromBytes } from '../src/features/phone/preview3dFallback.ts';

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function installRelayMemorySocket(t) {
  const originalRtc = globalThis.RTCPeerConnection;
  const originalWs = globalThis.WebSocket;
  const sentFrames = [];
  class RelayMemorySocket {
    static OPEN = 1;
    static all = new Set();
    readyState = 0;
    constructor() {
      RelayMemorySocket.all.add(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(text) {
      sentFrames.push(text);
      const msg = JSON.parse(text);
      if (msg[0] === 'REQ') {
        this.sub = msg[1];
        this.filter = msg[2];
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['EOSE', this.sub]) }));
      }
      if (msg[0] === 'EVENT') {
        for (const s of RelayMemorySocket.all) {
          if (s.readyState === 1 && s.filter?.authors.includes(msg[1].pubkey)) {
            queueMicrotask(() => s.onmessage?.({ data: JSON.stringify(['EVENT', s.sub, msg[1]]) }));
          }
        }
      }
    }
    close() {
      this.readyState = 3;
      RelayMemorySocket.all.delete(this);
      this.onclose?.();
    }
  }
  globalThis.RTCPeerConnection = undefined;
  globalThis.WebSocket = RelayMemorySocket;
  t.after(() => {
    globalThis.RTCPeerConnection = originalRtc;
    globalThis.WebSocket = originalWs;
    RelayMemorySocket.all.clear();
  });
  return sentFrames;
}

test('workspace_preview_3d serves 24 KiB DC chunks, 12 KiB relay chunks over PeerDesktop DiscoveryRoom, and enforces 3.5 MiB ceiling', async t => {
  const sentFrames = installRelayMemorySocket(t);

  const workspace = new CompanionWorkspace();
  const glbBytes = new Uint8Array(60000);
  for (let i = 0; i < glbBytes.length; i++) glbBytes[i] = (i * 31) & 0xff;
  const sha = sha256Hex(glbBytes);
  const meta = {
    id: 'mesh_v1',
    revision: 0,
    sha256: sha,
    size: glbBytes.length,
    triangles: 16400,
    format: 'glb',
    maxEdgePx: 1024,
    editState: { ...DEFAULT_PREVIEW_EDIT_STATE },
  };
  await workspace.setPreview3d(meta, glbBytes, () => true);
  workspace.publish({
    view: {
      project: 'Preview Car',
      mode: 'Image to 3D',
      stage: 'Result',
      prompt: '',
      inputs: [],
      fields: [],
      actions: [],
      notice: '',
    },
  });

  // Reject > 3.5 MiB preview3d
  const oversize = new Uint8Array(PREVIEW_3D_MAX_BYTES + 1);
  await assert.rejects(
    workspace.setPreview3d({ ...meta, size: oversize.byteLength, sha256: sha256Hex(oversize) }, oversize),
    /3\.5 MiB/,
  );

  // Direct DataChannel chunk sizing (up to 24 KiB)
  const dcReply = await workspace.command('phone', {
    type: 'workspace_preview_3d',
    id: 'mesh_v1',
    sha256: sha,
    offset: 0,
    length: PREVIEW_3D_DC_CHUNK_BYTES,
  }, { direct: true });
  assert.equal(Buffer.from(dcReply.asset.bytes, 'base64').length, PREVIEW_3D_DC_CHUNK_BYTES);
  assert.equal(dcReply.asset.sha256, sha);

  // Validation checks
  await assert.rejects(workspace.command('phone', { type: 'workspace_preview_3d', id: '', sha256: sha }), /Invalid 3D preview id/);
  await assert.rejects(workspace.command('phone', { type: 'workspace_preview_3d', id: 'mesh_v1', sha256: 'bad' }), /Invalid 3D preview sha256/);
  await assert.rejects(workspace.command('phone', { type: 'workspace_preview_3d', id: 'mesh_v1', sha256: sha, offset: 999999 }), /Invalid 3D preview offset/);
  await assert.rejects(workspace.command('phone', { type: 'workspace_preview_3d', id: 'mesh_v1', sha256: sha, offset: 0, length: 0 }), /Invalid chunk length/);

  // Relay round-trip via PeerDesktop + DiscoveryRoom + bundled workspaceClient.fetchPreview3d
  const trust = await PeerDesktop.register();
  const phoneIdentity = await createIdentity();
  trust.devices['phone-preview'] = { name: 'Preview Phone', publicKey: phoneIdentity.publicKey };
  const desktop = new PeerDesktop(trust, async () => {}, async () => {}, () => {}, () => {});
  desktop.setWorkspaceHandler((device, command, direct) => workspace.dispatch(device, command, { direct }));
  desktop.start();
  t.after(() => desktop.stop());
  for (let i = 0; i < 50 && desktop.rooms.size === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));

  const deviceRef = {
    service: PEER_SERVICE,
    deviceId: 'phone-preview',
    deviceToken: '',
    identity: phoneIdentity,
    desktopPublicKey: trust.identity.publicKey,
    name: 'Desktop',
  };

  const bundled = await build({
    stdin: {
      contents: `export { fetchPreview3d } from './packages/pairing-client/workspaceClient.ts';`,
      resolveDir: new URL('../../Genie3D-Companion/', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'),
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [{
      name: 'real-remote-client',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/client$/ }, () => ({ path: 'real-remote-client', namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: `
            export const remoteCommand = (...args) => globalThis.__previewSyncClient.remoteCommand(...args);
            export const getDeviceRoute = () => 'signaling_only';
          `,
        }));
      },
    }],
  });
  const { fetchPreview3d } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].contents).toString('base64'));
  globalThis.__previewSyncClient = { remoteCommand };
  t.after(() => { delete globalThis.__previewSyncClient; });

  const cacheStore = new Map();
  const cache = {
    async get(key) { return cacheStore.get(key); },
    async set(key, value) { cacheStore.set(key, value); },
  };

  const snap = await remoteCommand(deviceRef, { type: 'workspace_get' });
  assert.equal(validatePreview3DMetadata(snap.workspace.preview3d), true);

  const fetched = await fetchPreview3d(deviceRef, snap.workspace.preview3d, { cache });
  assert.equal(fetched.fromCache, false);
  assert.deepEqual(fetched.bytes, glbBytes);
  assert.ok(
    sentFrames.every(frame => {
      const parsed = JSON.parse(frame);
      if (parsed[0] !== 'EVENT') return true;
      return typeof parsed[1]?.content === 'string' && parsed[1].content.length <= 50000;
    }),
    'Every DiscoveryRoom Nostr EVENT content must stay <= 50000 chars',
  );

  // Re-fetch hits local cache with zero extra relay frames
  const frameCountBefore = sentFrames.length;
  const cached = await fetchPreview3d(deviceRef, snap.workspace.preview3d, { cache });
  assert.equal(cached.fromCache, true);
  assert.deepEqual(cached.bytes, glbBytes);
  assert.equal(sentFrames.length, frameCountBefore);
});

test('preview_edit round-trip supports all 10 ops, preserves sha256 on display-only edits, regenerates on geometry edits, and enforces conflicts', async () => {
  const workspace = new CompanionWorkspace();
  let editState = { ...DEFAULT_PREVIEW_EDIT_STATE };
  let glbBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  let previewRev = 0;

  const publishPreview = async (bytes, nextEdit) => {
    const sha = sha256Hex(bytes);
    await workspace.setPreview3d({
      id: 'mesh_1',
      revision: previewRev,
      sha256: sha,
      size: bytes.byteLength,
      triangles: 500,
      format: 'glb',
      editState: nextEdit,
    }, bytes);
  };

  const publishView = () => {
    workspace.publish({
      view: {
        project: 'Edit Car',
        mode: 'Image to 3D',
        stage: 'Result',
        prompt: '',
        inputs: [{ id: 'mesh_1', name: 'Mesh 1', selected: true, role: 'result', order: 0 }],
        fields: [],
        actions: [{ id: 'preview_edit', label: 'Edit 3D preview', enabled: true }],
        notice: '',
      },
      act: async (action, value) => {
        if (action !== 'preview_edit') throw new Error('Unknown action');
        const payload = parsePreviewEditPayload(value);
        previewRev += 1;
        if (payload.op === 'rotate_x' || payload.op === 'rotate_y' || payload.op === 'rotate_z') {
          if (payload.op === 'rotate_x') editState = { ...editState, pitchDeg: editState.pitchDeg + payload.degrees };
          if (payload.op === 'rotate_y') editState = { ...editState, yawDeg: editState.yawDeg + payload.degrees };
          if (payload.op === 'rotate_z') editState = { ...editState, rollDeg: editState.rollDeg + payload.degrees };
          glbBytes = new Uint8Array(glbBytes.map((b, idx) => (b + idx + previewRev) & 0xff));
          await publishPreview(glbBytes, editState);
          return;
        }
        if (payload.op === 'auto_level') {
          editState = { ...editState, autoLeveled: true };
          glbBytes = new Uint8Array(glbBytes.map(b => b ^ 0x11));
          await publishPreview(glbBytes, editState);
          return;
        }
        if (payload.op === 'reset_orientation') {
          editState = { ...editState, pitchDeg: 0, yawDeg: 0, rollDeg: 0, autoLeveled: false };
          glbBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
          await publishPreview(glbBytes, editState);
          return;
        }
        if (payload.op === 'toggle_textures') editState = { ...editState, textures: payload.enabled ?? !editState.textures };
        if (payload.op === 'toggle_wireframe') editState = { ...editState, wireframe: payload.enabled ?? !editState.wireframe };
        if (payload.op === 'toggle_spin') editState = { ...editState, spin: payload.enabled ?? !editState.spin };
        if (payload.op === 'set_lighting') editState = { ...editState, lighting: payload.lighting };
        if (payload.op === 'set_material') editState = { ...editState, materialPreset: payload.materialPreset, tintHex: payload.tintHex ?? null };
        const current = workspace.snapshot().preview3d;
        workspace.updatePreview3dMetadata({ ...current, revision: previewRev, editState });
      },
    });
  };

  await publishPreview(glbBytes, editState);
  publishView();

  const initialSnap = workspace.snapshot();
  const initialSha = initialSnap.preview3d.sha256;

  // Display-only ops preserve sha256 and increment revision
  const displayOps = [
    { op: 'toggle_textures', enabled: false },
    { op: 'toggle_wireframe', enabled: true },
    { op: 'toggle_spin', enabled: false },
    { op: 'set_lighting', lighting: 'dramatic' },
    { op: 'set_material', materialPreset: 'gloss', tintHex: '#60A5FA' },
  ];
  for (const op of displayOps) {
    const rev = workspace.snapshot().revision;
    const reply = await workspace.command('phone', {
      type: 'workspace_action',
      revision: rev,
      operationId: crypto.randomUUID(),
      selectedIds: ['mesh_1'],
      action: 'preview_edit',
      value: JSON.stringify(op),
    });
    assert.equal(reply.workspace.preview3d.sha256, initialSha);
    assert.equal(reply.workspace.preview3d.revision, previewRev);
  }
  assert.equal(workspace.snapshot().preview3d.editState.lighting, 'dramatic');
  assert.equal(workspace.snapshot().preview3d.editState.materialPreset, 'gloss');
  assert.equal(workspace.snapshot().preview3d.editState.tintHex, '#60A5FA');

  // Geometry-mutating ops regenerate GLB bytes + sha256
  const geomOps = [
    { op: 'rotate_x', degrees: 15 },
    { op: 'rotate_y', degrees: 90 },
    { op: 'rotate_z', degrees: -45 },
    { op: 'auto_level' },
    { op: 'reset_orientation' },
  ];
  let prevSha = initialSha;
  for (const op of geomOps) {
    const rev = workspace.snapshot().revision;
    const reply = await workspace.command('phone', {
      type: 'workspace_action',
      revision: rev,
      operationId: crypto.randomUUID(),
      selectedIds: ['mesh_1'],
      action: 'preview_edit',
      value: JSON.stringify(op),
    });
    assert.notEqual(reply.workspace.preview3d.sha256, prevSha);
    prevSha = reply.workspace.preview3d.sha256;
  }
  assert.equal(workspace.snapshot().preview3d.editState.pitchDeg, 0);
  assert.equal(workspace.snapshot().preview3d.editState.autoLeveled, false);

  // Stale revision & wrong selectedIds conflicts
  const stale = await workspace.command('phone', {
    type: 'workspace_action',
    revision: initialSnap.revision,
    operationId: crypto.randomUUID(),
    selectedIds: ['mesh_1'],
    action: 'preview_edit',
    value: JSON.stringify({ op: 'toggle_spin', enabled: true }),
  });
  assert.equal(stale.conflict, true);

  const wrongSel = await workspace.command('phone', {
    type: 'workspace_action',
    revision: workspace.snapshot().revision,
    operationId: crypto.randomUUID(),
    selectedIds: ['wrong'],
    action: 'preview_edit',
    value: JSON.stringify({ op: 'toggle_spin', enabled: true }),
  });
  assert.equal(wrongSel.conflict, true);

  // Invalid preview_edit payload rejects
  await assert.rejects(
    workspace.command('phone', {
      type: 'workspace_action',
      revision: workspace.snapshot().revision,
      operationId: crypto.randomUUID(),
      selectedIds: ['mesh_1'],
      action: 'preview_edit',
      value: JSON.stringify({ op: 'rotate_x', degrees: 999 }),
    }),
    /degrees/,
  );
});

test('workspace_projects, workspace_media_list, and workspace_get compact to <= 17 KiB on relay and handle project switching idempotency', async t => {
  const sentFrames = installRelayMemorySocket(t);
  const workspace = new CompanionWorkspace();

  const verboseProjects = Array.from({ length: 40 }, (_, i) => ({
    id: `project-${i}-${'x'.repeat(80)}`,
    name: `Verbose Project ${i} ${'Car '.repeat(80)}`,
    updatedAt: '2026-11-27T00:00:00Z',
    photoCount: i + 1,
    mode: 'multi-photo',
    stage: 'Result',
    hasPreview3d: true,
    thumbnailAsset: `proj:thumb:${i}:${'a'.repeat(180)}`,
  }));

  const verboseMedia = Array.from({ length: 40 }, (_, i) => ({
    id: `media-${i}`,
    name: `photo-${i}-${'m'.repeat(300)}.jpg`,
    kind: 'image',
    createdAt: '2026-11-27T00:00:00Z',
    size: 204800,
    preview: `media:thumb:${i}:${'b'.repeat(200)}`,
  }));

  let activeProjectName = 'Initial';
  let openedCount = 0;
  let createdCount = 0;
  const publish = () => {
    workspace.publish({
      view: {
        project: activeProjectName,
        mode: 'Image to 3D',
        stage: 'Result',
        prompt: 'P'.repeat(600),
        inputs: Array.from({ length: 40 }, (_, i) => ({
          id: `in-${i}`,
          name: `Input ${i} ${'N'.repeat(280)}`,
          selected: i === 0,
          role: 'result',
          order: i,
        })),
        fields: [],
        actions: Array.from({ length: 40 }, (_, i) => ({
          id: `version:v${i}`,
          label: `Select Version ${i} ${'V'.repeat(240)}`,
          enabled: true,
        })),
        notice: 'N'.repeat(400),
      },
    });
  };
  publish();

  workspace.setProjectList(({ offset, limit }) => ({
    projects: verboseProjects.slice(offset, offset + limit),
    total: verboseProjects.length,
    offset,
    limit,
    hasMore: offset + limit < verboseProjects.length,
  }));
  workspace.setMediaList(({ offset, limit }) => ({
    items: verboseMedia.slice(offset, offset + limit),
    total: verboseMedia.length,
    offset,
    limit,
    hasMore: offset + limit < verboseMedia.length,
  }));
  workspace.setProjectOpen(async path => {
    openedCount++;
    activeProjectName = `Opened:${path}`;
    publish();
  });
  workspace.setProjectCreate(async ({ name }) => {
    createdCount++;
    activeProjectName = name || 'Untitled Project';
    publish();
  });

  const trust = await PeerDesktop.register();
  const phoneIdentity = await createIdentity();
  trust.devices['phone-relay'] = { name: 'Relay Phone', publicKey: phoneIdentity.publicKey };
  const desktop = new PeerDesktop(trust, async () => {}, async () => {}, () => {}, () => {});
  desktop.setWorkspaceHandler((device, command, direct) => workspace.dispatch(device, command, { direct }));
  desktop.start();
  t.after(() => desktop.stop());
  for (let i = 0; i < 50 && desktop.rooms.size === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));

  const deviceRef = {
    service: PEER_SERVICE,
    deviceId: 'phone-relay',
    deviceToken: '',
    identity: phoneIdentity,
    desktopPublicKey: trust.identity.publicKey,
    name: 'Desktop',
  };

  // 1. workspace_projects compacts under 17 KiB relay cap and sets hasMore: true
  const projReply = await remoteCommand(deviceRef, { type: 'workspace_projects', offset: 0, limit: 40 });
  assert.ok(Buffer.byteLength(JSON.stringify(projReply), 'utf8') <= WORKSPACE_RELAY_JSON_MAX_BYTES);
  assert.equal(projReply.hasMore, true);
  assert.equal(projReply.total, 40);
  assert.ok(projReply.projects.length > 0 && projReply.projects.length < 40);

  // 2. workspace_media_list compacts under 17 KiB relay cap and sets hasMore: true
  const mediaReply = await remoteCommand(deviceRef, { type: 'workspace_media_list', offset: 0, limit: 40, kind: 'image' });
  assert.ok(Buffer.byteLength(JSON.stringify(mediaReply), 'utf8') <= WORKSPACE_RELAY_JSON_MAX_BYTES);
  assert.equal(mediaReply.hasMore, true);
  assert.equal(mediaReply.total, 40);
  assert.ok(mediaReply.items.length > 0 && mediaReply.items.length < 40);

  // 3. workspace_get compacts oversized snapshot under 17 KiB relay cap
  const snapReply = await remoteCommand(deviceRef, { type: 'workspace_get' });
  assert.ok(Buffer.byteLength(JSON.stringify(snapReply), 'utf8') <= WORKSPACE_RELAY_JSON_MAX_BYTES);
  assert.equal(snapReply.workspace.inputs[0].selected, true);

  // 4. workspace_open_project & workspace_new_project idempotency & stale revision check
  const opOpenId = crypto.randomUUID();
  const open1 = await remoteCommand(deviceRef, { type: 'workspace_open_project', projectId: 'car-1', operationId: opOpenId });
  const open2 = await remoteCommand(deviceRef, { type: 'workspace_open_project', projectId: 'car-1', operationId: opOpenId });
  assert.equal(open1.workspace.project, 'Opened:car-1');
  assert.equal(open2.workspace.project, 'Opened:car-1');
  assert.equal(openedCount, 1);

  const staleOpen = await remoteCommand(deviceRef, {
    type: 'workspace_open_project',
    projectId: 'car-2',
    revision: 'stale-rev',
    operationId: crypto.randomUUID(),
  });
  assert.equal(staleOpen.conflict, true);
  assert.equal(openedCount, 1);

  const createReply = await remoteCommand(deviceRef, {
    type: 'workspace_new_project',
    name: 'Fresh Project',
    operationId: crypto.randomUUID(),
  });
  assert.equal(createReply.workspace.project, 'Fresh Project');
  assert.equal(createdCount, 1);
  assert.ok(
    sentFrames.every(frame => {
      const parsed = JSON.parse(frame);
      if (parsed[0] !== 'EVENT') return true;
      return typeof parsed[1]?.content === 'string' && parsed[1].content.length <= 50000;
    }),
  );
});

test('operationId retry switching from DataChannel (17,408 < size <= 32,768 B) to DiscoveryRoom relay compacts to <= 17,408 B without mutating cached DC reply', async t => {
  const sentFrames = installRelayMemorySocket(t);
  const workspace = new CompanionWorkspace();
  let editState = { ...DEFAULT_PREVIEW_EDIT_STATE };
  let actExecutions = 0;

  const glbBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  await workspace.setPreview3d({
    id: 'mesh_switch',
    revision: 0,
    sha256: sha256Hex(glbBytes),
    size: glbBytes.byteLength,
    triangles: 400,
    format: 'glb',
    editState,
  }, glbBytes);

  const publish = () => {
    workspace.publish({
      view: {
        project: 'Switch Car',
        mode: 'Image to 3D',
        stage: 'Result',
        prompt: 'P'.repeat(200),
        inputs: Array.from({ length: 24 }, (_, i) => ({
          id: `in-${i}`,
          name: `Input ${i} ${'X'.repeat(360)}`,
          selected: i === 0,
          role: 'result',
          order: i,
        })),
        fields: [],
        actions: [
          { id: 'preview_edit', label: 'Edit 3D preview', enabled: true },
          ...Array.from({ length: 30 }, (_, i) => ({
            id: `version:v${i}`,
            label: `Select Version ${i} ${'Y'.repeat(360)}`,
            enabled: true,
          })),
        ],
        notice: 'N'.repeat(120),
      },
      act: async (action, value) => {
        if (action !== 'preview_edit') throw new Error('Unexpected action');
        actExecutions++;
        const payload = parsePreviewEditPayload(value);
        if (payload.op === 'set_lighting') {
          editState = { ...editState, lighting: payload.lighting };
          const current = workspace.snapshot().preview3d;
          workspace.updatePreview3dMetadata({ ...current, revision: current.revision + 1, editState });
        }
      },
    });
  };
  publish();

  const rawSnapshotBytes = Buffer.byteLength(JSON.stringify(workspace.snapshot()), 'utf8');
  assert.ok(
    rawSnapshotBytes > WORKSPACE_RELAY_JSON_MAX_BYTES && rawSnapshotBytes <= 32768,
    `Expected snapshot between 17,408 and 32,768 B, got ${rawSnapshotBytes}`,
  );

  const trust = await PeerDesktop.register();
  const phoneIdentity = await createIdentity();
  trust.devices['phone-switch'] = { name: 'Switch Phone', publicKey: phoneIdentity.publicKey };
  const desktop = new PeerDesktop(trust, async () => {}, async () => {}, () => {}, () => {});
  desktop.setWorkspaceHandler((device, command, direct) => workspace.dispatch(device, command, { direct }));
  desktop.start();
  t.after(() => desktop.stop());
  for (let i = 0; i < 50 && desktop.rooms.size === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));

  const deviceRef = {
    service: PEER_SERVICE,
    deviceId: 'phone-switch',
    deviceToken: '',
    identity: phoneIdentity,
    desktopPublicKey: trust.identity.publicKey,
    name: 'Desktop',
  };

  const cmd = {
    type: 'workspace_action',
    revision: workspace.snapshot().revision,
    operationId: 'op-dc-to-relay-retry-0001',
    selectedIds: ['in-0'],
    action: 'preview_edit',
    value: JSON.stringify({ op: 'set_lighting', lighting: 'dramatic' }),
  };

  // 1. Initial execution on DataChannel (direct=true)
  const ack = await workspace.dispatch('phone-switch', cmd, { direct: true });
  assert.equal(ack.pending, true);
  for (let i = 0; i < 50 && workspace.snapshot().busy; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const dcReplyBefore = await workspace.dispatch('phone-switch', cmd, { direct: true });
  const dcBytesBefore = Buffer.byteLength(JSON.stringify(dcReplyBefore), 'utf8');
  assert.ok(dcBytesBefore > WORKSPACE_RELAY_JSON_MAX_BYTES && dcBytesBefore <= 32768);
  assert.equal(dcReplyBefore.workspace.preview3d.editState.lighting, 'dramatic');
  assert.equal(actExecutions, 1);

  // 2. Retry same operationId over DiscoveryRoom relay (direct=false)
  const relayReply = await remoteCommand(deviceRef, cmd);
  const relayBytes = Buffer.byteLength(JSON.stringify(relayReply), 'utf8');
  assert.ok(
    relayBytes <= WORKSPACE_RELAY_JSON_MAX_BYTES,
    `Relay retry reply must be <= ${WORKSPACE_RELAY_JSON_MAX_BYTES} B, got ${relayBytes}`,
  );
  assert.equal(relayReply.workspace.preview3d.editState.lighting, 'dramatic');
  assert.equal(actExecutions, 1, 'Retry with same operationId must not re-execute act');

  // 3. Cached DataChannel reply remains intact and unmutated
  const dcReplyAfter = await workspace.dispatch('phone-switch', cmd, { direct: true });
  assert.equal(Buffer.byteLength(JSON.stringify(dcReplyAfter), 'utf8'), dcBytesBefore);
  assert.deepEqual(dcReplyAfter, dcReplyBefore);

  // 4. All DiscoveryRoom Nostr EVENT frames stayed within ceiling
  assert.ok(
    sentFrames.every(frame => {
      const parsed = JSON.parse(frame);
      if (parsed[0] !== 'EVENT') return true;
      return typeof parsed[1]?.content === 'string' && parsed[1].content.length <= 50000;
    }),
  );
});

test('preview3dFallback offline passthrough enforces <= 20,000 triangles before returning source bytes', async () => {
  const makeMinimalGlbWithTriCount = triangles => {
    const jsonBytes = Buffer.from(
      JSON.stringify({
        asset: { version: '2.0' },
        meshes: [{ primitives: [{ indices: 0 }] }],
        accessors: [{ count: triangles * 3 }],
      }),
      'utf8',
    );
    const pad = (4 - (jsonBytes.length % 4)) % 4;
    const paddedJson = Buffer.concat([jsonBytes, Buffer.alloc(pad, 0x20)]);
    const header = Buffer.alloc(20);
    header.writeUInt32LE(0x46546c67, 0);
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(20 + paddedJson.length, 8);
    header.writeUInt32LE(paddedJson.length, 12);
    header.writeUInt32LE(0x4e4f534a, 16);
    return new Uint8Array(Buffer.concat([header, paddedJson]));
  };

  const compactGlb = makeMinimalGlbWithTriCount(5000);
  assert.equal(countGlbTrianglesFromBytes(compactGlb), 5000);
  const direct = await buildCompactPreview3d({
    id: 'compact-5k',
    revision: 1,
    sourceBlob: new Blob([compactGlb], { type: 'model/gltf-binary' }),
  });
  assert.equal(direct.meta.triangles, 5000);
  assert.deepEqual(direct.bytes, compactGlb);

  const highTriSmallGlb = makeMinimalGlbWithTriCount(25000);
  assert.equal(countGlbTrianglesFromBytes(highTriSmallGlb), 25000);
  await assert.rejects(
    buildCompactPreview3d({
      id: 'high-poly-25k',
      revision: 1,
      sourceBlob: new Blob([highTriSmallGlb], { type: 'model/gltf-binary' }),
    }),
  );
});
