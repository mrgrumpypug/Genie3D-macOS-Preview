import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { build } from '../../Genie3D-Companion/apps/pwa/node_modules/esbuild/lib/main.js';
import {
  DEFAULT_PREVIEW_EDIT_STATE,
  PREVIEW_3D_DC_CHUNK_BYTES,
  PREVIEW_3D_MAX_BYTES,
  PREVIEW_3D_RELAY_CHUNK_BYTES,
  WORKSPACE_LIST_DEFAULT_LIMIT,
  WORKSPACE_LIST_MAX_LIMIT,
  clampListPagination,
  isValidSha256Hex,
  parsePreviewEditPayload,
  sanitizePreviewEditState,
  validatePreview3DMetadata,
} from '../src/features/phone/workspaceProtocol.ts';
import { createIdentity, encrypt, decrypt, uploadRemote } from '../src/features/phone/remoteClient.ts';
import { RemoteDesktop } from '../src/features/phone/remoteDesktop.ts';

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('mirrored protocol, client, and native peer assets remain byte-identical', async () => {
  const [rc, cc, wp, cw, iosJs, andJs, iosHtml, andHtml] = await Promise.all([
    readFile(new URL('../src/features/phone/remoteClient.ts', import.meta.url)),
    readFile(new URL('../../Genie3D-Companion/packages/pairing-client/client.ts', import.meta.url)),
    readFile(new URL('../src/features/phone/workspaceProtocol.ts', import.meta.url)),
    readFile(new URL('../../Genie3D-Companion/packages/pairing-client/workspace.ts', import.meta.url)),
    readFile(new URL('../../Genie3D-Companion/apps/ios/Genie3DCompanion/PeerAssets/peer.js', import.meta.url)),
    readFile(new URL('../../Genie3D-Companion/apps/android/app/src/main/assets/peer/peer.js', import.meta.url)),
    readFile(new URL('../../Genie3D-Companion/apps/ios/Genie3DCompanion/PeerAssets/index.html', import.meta.url)),
    readFile(new URL('../../Genie3D-Companion/apps/android/app/src/main/assets/peer/index.html', import.meta.url)),
  ]);
  assert.equal(Buffer.compare(rc, cc), 0, 'remoteClient.ts must match client.ts byte-for-byte');
  assert.equal(Buffer.compare(wp, cw), 0, 'workspaceProtocol.ts must match workspace.ts byte-for-byte');
  assert.equal(Buffer.compare(iosJs, andJs), 0, 'iOS PeerAssets/peer.js must match Android assets/peer/peer.js');
  assert.equal(Buffer.compare(iosHtml, andHtml), 0, 'iOS PeerAssets/index.html must match Android assets/peer/index.html');
});

test('design tokens align with desktop DNA while keeping background and text maps flat strings', async () => {
  const tokens = JSON.parse(await readFile(new URL('../../Genie3D-Companion/packages/design-tokens/tokens.json', import.meta.url), 'utf8'));
  assert.equal(tokens.colors.background.primary, '#07070E');
  assert.equal(tokens.colors.background.secondary, '#0E0E1A');
  assert.equal(tokens.colors.background.surface, '#13151E');
  assert.equal(tokens.colors.accent.gradientStart, '#60A5FA');
  assert.equal(tokens.colors.accent.gradientEnd, '#A78BFA');
  assert.equal(tokens.colors.viewport.bgCenter, '#0A0A18');
  assert.equal(tokens.colors.viewport.bgEdge, '#050508');
  assert.equal(tokens.radii.omnibox, '22px');
  assert.equal(tokens.radii.modal, '24px');
  assert.equal(tokens.radii.popup, '16px');
  for (const key of ['primary', 'secondary', 'surface', 'elevated']) {
    assert.equal(typeof tokens.colors.background[key], 'string');
  }
  for (const key of ['primary', 'secondary', 'muted', 'inverse']) {
    assert.equal(typeof tokens.colors.text[key], 'string');
  }
  for (const val of Object.values(tokens.colors.background)) assert.equal(typeof val, 'string');
  for (const val of Object.values(tokens.colors.text)) assert.equal(typeof val, 'string');
});

test('native heartbeat clients do not force directOnly: true on ping', async () => {
  const [swift, kotlin] = await Promise.all([
    readFile(new URL('../../Genie3D-Companion/apps/ios/Genie3DCompanion/Core/Transport/RemotePairingClient.swift', import.meta.url), 'utf8'),
    readFile(new URL('../../Genie3D-Companion/apps/android/app/src/main/java/com/genie3d/companion/core/network/RemotePairingClient.kt', import.meta.url), 'utf8'),
  ]);
  const swiftHeartbeat = swift.slice(swift.indexOf('static func heartbeat()'), swift.indexOf('private static func cryptKey'));
  const ktHeartbeat = kotlin.slice(kotlin.indexOf('suspend fun heartbeat()'), kotlin.indexOf('private suspend fun command'));
  assert.equal(swiftHeartbeat.includes('directOnly'), false);
  assert.equal(ktHeartbeat.includes('directOnly'), false);
});

test('PreviewEditState, Preview3DMetadata, PreviewEditPayload, and pagination validators enforce bounds', () => {
  const sanitized = sanitizePreviewEditState({
    pitchDeg: 999,
    yawDeg: Number.NaN,
    rollDeg: -500,
    autoLeveled: 'yes',
    lighting: 'neon',
    materialPreset: 'clay',
    tintHex: '#60A5FA',
  });
  assert.deepEqual(sanitized, {
    ...DEFAULT_PREVIEW_EDIT_STATE,
    pitchDeg: 360,
    yawDeg: 0,
    rollDeg: -360,
    materialPreset: 'clay',
    tintHex: '#60A5FA',
  });

  const digest = 'a'.repeat(64);
  assert.equal(isValidSha256Hex(digest), true);
  assert.equal(isValidSha256Hex('A'.repeat(64)), false);
  assert.equal(validatePreview3DMetadata({
    id: 'mesh_v1',
    revision: 3,
    sha256: digest,
    size: 1024,
    triangles: 18000,
    format: 'glb',
    maxEdgePx: 1024,
    editState: DEFAULT_PREVIEW_EDIT_STATE,
  }), true);
  assert.equal(validatePreview3DMetadata({
    id: 'mesh_v1',
    revision: 3,
    sha256: digest,
    size: PREVIEW_3D_MAX_BYTES + 1,
    triangles: 18000,
    format: 'glb',
    editState: DEFAULT_PREVIEW_EDIT_STATE,
  }), false);
  assert.equal(validatePreview3DMetadata({
    id: 'mesh_v1',
    revision: 3,
    sha256: digest,
    size: 1024,
    triangles: 18000,
    format: 'glb',
    editState: { ...DEFAULT_PREVIEW_EDIT_STATE, pitchDeg: -360, yawDeg: 360, rollDeg: 0 },
  }), true);
  for (const badAngles of [
    { pitchDeg: 999 },
    { yawDeg: -361 },
    { rollDeg: 360.001 },
  ]) {
    assert.equal(validatePreview3DMetadata({
      id: 'mesh_v1',
      revision: 3,
      sha256: digest,
      size: 1024,
      triangles: 18000,
      format: 'glb',
      editState: { ...DEFAULT_PREVIEW_EDIT_STATE, ...badAngles },
    }), false);
  }

  assert.deepEqual(parsePreviewEditPayload(JSON.stringify({ op: 'rotate_y', degrees: 90 })), { op: 'rotate_y', degrees: 90 });
  assert.deepEqual(parsePreviewEditPayload({ op: 'set_material', materialPreset: 'matte', tintHex: '#FFAA00' }), { op: 'set_material', materialPreset: 'matte', tintHex: '#FFAA00' });
  assert.throws(() => parsePreviewEditPayload({ op: 'rotate_x', degrees: 720 }), /degrees/);
  assert.throws(() => parsePreviewEditPayload({ op: 'set_lighting', lighting: 'invalid' }), /lighting/);
  assert.throws(() => parsePreviewEditPayload({ op: 'set_material', materialPreset: 'clay', tintHex: 'red' }), /tint/);
  assert.throws(() => parsePreviewEditPayload({ op: 'unknown_op' }), /Unsupported/);

  assert.deepEqual(clampListPagination(-5, 999), { offset: 0, limit: WORKSPACE_LIST_MAX_LIMIT });
  assert.deepEqual(clampListPagination(undefined, undefined), { offset: 0, limit: WORKSPACE_LIST_DEFAULT_LIMIT });
});

test('workspaceClient fetchPreview3d, downloadWorkspaceFile relay chunking, and v2 workspace helpers work end-to-end', async t => {
  const bundled = await build({
    stdin: {
      contents: `export {
        fetchPreview3d,
        downloadWorkspaceFile,
        sendPreviewEdit,
        fetchWorkspaceProjects,
        openWorkspaceProject,
        createWorkspaceProject,
        fetchWorkspaceMediaList,
      } from './packages/pairing-client/workspaceClient.ts';`,
      resolveDir: new URL('../../Genie3D-Companion/', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'),
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [{
      name: 'mock-client',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/client$/ }, () => ({ path: 'mock-client', namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: `
            export const remoteCommand = (...args) => globalThis.__v2Mock.command(...args);
            export const getDeviceRoute = (id) => globalThis.__v2Mock.route(id);
          `,
        }));
      },
    }],
  });
  const api = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].contents).toString('base64'));
  t.after(() => { delete globalThis.__v2Mock; });

  const glbBytes = crypto.getRandomValues(new Uint8Array(60000));
  const sha = sha256Hex(glbBytes);
  const meta = {
    id: 'preview-1',
    revision: 5,
    sha256: sha,
    size: glbBytes.length,
    triangles: 14200,
    format: 'glb',
    editState: DEFAULT_PREVIEW_EDIT_STATE,
  };

  let route = 'direct_p2p';
  const calls = [];
  let tamper = false;
  globalThis.__v2Mock = {
    route: () => route,
    command: async (_device, cmd) => {
      calls.push(cmd);
      if (cmd.type === 'workspace_preview_3d') {
        const len = cmd.length ?? PREVIEW_3D_DC_CHUNK_BYTES;
        const slice = glbBytes.subarray(cmd.offset, Math.min(glbBytes.length, cmd.offset + len));
        const copy = new Uint8Array(slice);
        if (tamper && cmd.offset === 0) copy[0] ^= 0xff;
        return {
          asset: {
            bytes: Buffer.from(copy).toString('base64'),
            offset: cmd.offset,
            total: glbBytes.length,
            mime: 'model/gltf-binary',
            sha256: sha,
          },
        };
      }
      if (cmd.type === 'workspace_download') {
        const len = cmd.length ?? PREVIEW_3D_DC_CHUNK_BYTES;
        const slice = glbBytes.subarray(cmd.offset, Math.min(glbBytes.length, cmd.offset + len));
        return {
          asset: {
            bytes: Buffer.from(slice).toString('base64'),
            offset: cmd.offset,
            total: glbBytes.length,
            mime: 'model/gltf-binary',
          },
        };
      }
      if (cmd.type === 'workspace_projects') {
        return {
          projects: [{ id: 'p1', name: 'Car', updatedAt: '2026-11-26T00:00:00Z', photoCount: 6, hasPreview3d: true, isActive: true }],
          total: 1,
          offset: cmd.offset,
          limit: cmd.limit,
          hasMore: false,
        };
      }
      if (cmd.type === 'workspace_media_list') {
        return {
          items: [{ id: 'm1', name: 'front.jpg', kind: 'image', createdAt: '2026-11-26T00:00:00Z', size: 220000 }],
          total: 1,
          offset: cmd.offset,
          limit: cmd.limit,
          hasMore: false,
        };
      }
      return {
        workspace: {
          protocol: 1,
          revision: 'rev-6',
          project: 'Car',
          mode: 'Image to 3D',
          stage: 'Result',
          prompt: '',
          inputs: [],
          fields: [],
          actions: [],
          notice: '',
          busy: false,
          preview3d: meta,
        },
      };
    },
  };

  const store = new Map();
  const cache = {
    async get(key) { return store.get(key); },
    async set(key, bytes) { store.set(key, bytes); },
  };
  const device = { service: 'peer://genie3d-v1', deviceId: 'dev-1', desktopPublicKey: 'pk' };

  // 1. DataChannel cache miss -> 24 KiB chunks, stored in cache
  const dcResult = await api.fetchPreview3d(device, meta, { cache });
  assert.equal(dcResult.fromCache, false);
  assert.deepEqual(dcResult.bytes, glbBytes);
  assert.ok(calls.filter(c => c.type === 'workspace_preview_3d').every(c => c.length <= PREVIEW_3D_DC_CHUNK_BYTES));
  assert.equal(calls.filter(c => c.type === 'workspace_preview_3d').length, Math.ceil(glbBytes.length / PREVIEW_3D_DC_CHUNK_BYTES));

  // 2. Cache hit -> 0 network calls
  calls.length = 0;
  const hitResult = await api.fetchPreview3d(device, meta, { cache });
  assert.equal(hitResult.fromCache, true);
  assert.deepEqual(hitResult.bytes, glbBytes);
  assert.equal(calls.length, 0);

  // 3. Corrupted cache entry -> falls back to relay 12 KiB chunks
  store.set(sha, new Uint8Array(glbBytes.length).fill(0));
  route = 'signaling_only';
  const relayResult = await api.fetchPreview3d(device, meta, { cache });
  assert.equal(relayResult.fromCache, false);
  assert.deepEqual(relayResult.bytes, glbBytes);
  const relayPreviewCalls = calls.filter(c => c.type === 'workspace_preview_3d');
  assert.equal(relayPreviewCalls.length, Math.ceil(glbBytes.length / PREVIEW_3D_RELAY_CHUNK_BYTES));
  assert.ok(relayPreviewCalls.every(c => c.length <= PREVIEW_3D_RELAY_CHUNK_BYTES));

  // 4. Tampered bytes -> rejected and NOT cached
  store.clear();
  tamper = true;
  await assert.rejects(api.fetchPreview3d(device, meta, { cache }), /checksum/);
  assert.equal(store.size, 0);
  tamper = false;

  // 5. Oversize metadata -> rejected before RPC
  calls.length = 0;
  await assert.rejects(api.fetchPreview3d(device, { ...meta, size: PREVIEW_3D_MAX_BYTES + 1 }, { cache }), /Invalid 3D preview/);
  assert.equal(calls.length, 0);

  // 6. Relay downloadWorkspaceFile uses 12 KiB chunks
  calls.length = 0;
  const dlBytes = await api.downloadWorkspaceFile(device, { id: 'dl-1', name: 'car.glb', size: glbBytes.length, sha256: sha });
  assert.deepEqual(dlBytes, glbBytes);
  assert.ok(calls.filter(c => c.type === 'workspace_download').every(c => c.length <= PREVIEW_3D_RELAY_CHUNK_BYTES));

  // 7. Typed v2 helpers
  calls.length = 0;
  const editReply = await api.sendPreviewEdit(device, { revision: 'rev-5', selectedIds: [], edit: { op: 'rotate_y', degrees: 90 } });
  assert.equal(editReply.workspace.revision, 'rev-6');
  const editCmd = calls.find(c => c.type === 'workspace_action');
  assert.equal(editCmd.action, 'preview_edit');
  assert.deepEqual(JSON.parse(editCmd.value), { op: 'rotate_y', degrees: 90 });

  const projects = await api.fetchWorkspaceProjects(device, { offset: -2, limit: 100, query: 'Car' });
  assert.equal(projects.projects.length, 1);
  assert.equal(projects.limit, WORKSPACE_LIST_MAX_LIMIT);

  const opened = await api.openWorkspaceProject(device, { projectId: 'p1', revision: 'rev-5' });
  assert.equal(opened.workspace.project, 'Car');

  const created = await api.createWorkspaceProject(device, { name: 'New Car', mode: 'Multi-photo' });
  assert.equal(created.workspace.protocol, 1);

  const media = await api.fetchWorkspaceMediaList(device, { kind: 'image', limit: 10 });
  assert.equal(media.items[0].name, 'front.jpg');
});

test('uploadRemote emits R4 begin metadata when supplied and preserves legacy begin payload when omitted', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const desktopIdentity = await createIdentity();
  const phoneIdentity = await createIdentity();
  const seenCommands = [];
  const trust = {
    service: 'direct:https://127.0.0.1:5393',
    desktopId: 'desktop',
    desktopToken: '',
    identity: desktopIdentity,
    devices: { 'phone-r4': { name: 'R4 Phone', publicKey: phoneIdentity.publicKey } },
  };
  const received = [];
  class InspectDirectDesktop extends RemoteDesktop {
    async command(device, value, direct) {
      seenCommands.push(value);
      return super.command(device, value, direct);
    }
  }
  const engine = new InspectDirectDesktop(
    trust,
    async () => {},
    async file => received.push(new Uint8Array(await file.arrayBuffer())),
    () => {},
    () => {},
  );
  t.after(() => engine.stop());

  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.op === 'command') {
      const payload = await engine.handle(body.device, body.id, body.payload, true);
      return Response.json({ payload });
    }
    return Response.json({}, { status: 400 });
  };

  const device = {
    service: trust.service,
    deviceId: 'phone-r4',
    deviceToken: '',
    identity: phoneIdentity,
    desktopPublicKey: desktopIdentity.publicKey,
    name: 'Desktop',
  };

  const sampleBytes = new Uint8Array(2048).fill(0x55);
  await uploadRemote(device, new File([sampleBytes], 'compressed.jpg', { type: 'image/jpeg' }), undefined, {
    uploadMode: 'compressed',
    originalWidth: 4032,
    originalHeight: 3024,
    originalBytes: 4200000,
    encodedWidth: 1600,
    encodedHeight: 1200,
    encodedBytes: 2048,
    exifBaked: true,
  });
  const compressedBegin = seenCommands.find(c => c.type === 'begin');
  assert.equal(compressedBegin.uploadMode, 'compressed');
  assert.equal(compressedBegin.originalWidth, 4032);
  assert.equal(compressedBegin.originalHeight, 3024);
  assert.equal(compressedBegin.originalBytes, 4200000);
  assert.equal(compressedBegin.encodedWidth, 1600);
  assert.equal(compressedBegin.encodedHeight, 1200);
  assert.equal(compressedBegin.encodedBytes, 2048);
  assert.equal(compressedBegin.exifBaked, true);

  seenCommands.length = 0;
  await uploadRemote(device, new File([sampleBytes], 'original-meta.jpg', { type: 'image/jpeg' }), undefined, {
    metadata: {
      uploadMode: 'original',
      originalWidth: 4000,
      originalHeight: 3000,
      originalBytes: 5120000,
      encodedWidth: 4000,
      encodedHeight: 3000,
      encodedBytes: 2048,
      exifBaked: false,
    },
    uploadMode: undefined,
    originalWidth: undefined,
    originalHeight: undefined,
    exifBaked: undefined,
    encodedBytes: 4096,
  });
  const preservedBegin = seenCommands.find(c => c.type === 'begin');
  assert.equal(preservedBegin.uploadMode, 'original');
  assert.equal(preservedBegin.originalWidth, 4000);
  assert.equal(preservedBegin.originalHeight, 3000);
  assert.equal(preservedBegin.originalBytes, 5120000);
  assert.equal(preservedBegin.encodedWidth, 4000);
  assert.equal(preservedBegin.encodedHeight, 3000);
  assert.equal(preservedBegin.encodedBytes, 4096);
  assert.equal(preservedBegin.exifBaked, false);

  seenCommands.length = 0;
  await uploadRemote(device, new File([sampleBytes], 'legacy.jpg', { type: 'image/jpeg' }));
  const legacyBegin = seenCommands.find(c => c.type === 'begin');
  assert.equal('uploadMode' in legacyBegin, false);
  assert.equal('exifBaked' in legacyBegin, false);
  assert.equal(received.length, 3);
});
