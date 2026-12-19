import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';

// Production uses bundler-style extensionless imports; resolve TS only for tests.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
        return next(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

import * as THREE from 'three';
const { useModelingStore } = await import('../src/features/modeling/useModelingStore.ts');
const {
  SCRATCH_SCENE_ID,
  createDefaultTransform,
} = await import('../src/features/modeling/types.ts');
const {
  bufferGeometryToMeshData,
  cloneMeshBufferData,
  computeMeshBounds,
  meshDataToBufferGeometry,
  primitiveToMeshBuffer,
} = await import('../src/features/modeling/scenePersistence.ts');
const {
  geometryAdapter,
  isAbortError,
} = await import('../src/features/modeling/geometryAdapter.ts');

const SDF_ENGINE_PATH = new URL('../src/features/modeling/engines/sdfEngine.ts', import.meta.url);
const BOOLEAN_ENGINE_PATH = new URL('../src/features/modeling/engines/booleanEngine.ts', import.meta.url);
const REPAIR_ENGINE_PATH = new URL('../src/features/modeling/engines/repairEngine.ts', import.meta.url);

function resetAllSessions(sessionId = SCRATCH_SCENE_ID) {
  useModelingStore.getState().resetSession(sessionId);
  useModelingStore.getState().setActiveSession(sessionId);
}

test('useModelingStore: addPrimitive supports all 6 shapes, selection, and transform undo/redo', () => {
  const sessionId = 'test-primitives-session';
  resetAllSessions(sessionId);
  const store = useModelingStore.getState();

  const kinds = ['sphere', 'box', 'cylinder', 'capsule', 'cone', 'torus'];
  const ids = kinds.map((kind) => store.addPrimitive(kind));

  let session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes.length, 6);
  assert.deepEqual(
    session.nodes.map((n) => (n.kind === 'primitive' ? n.primitive : null)),
    kinds
  );
  assert.deepEqual(session.selectedNodeIds, [ids[5]]);

  // Multi-select
  store.selectNode(ids[0], false);
  store.selectNode(ids[1], true);
  session = useModelingStore.getState().sessions[sessionId];
  assert.deepEqual(session.selectedNodeIds, [ids[0], ids[1]]);

  // Live drag without undo, then commit with recordUndo=true
  store.updateNodeTransform(ids[0], { position: [0.5, 0, 0] }, false);
  store.updateNodeTransform(ids[0], { position: [1.25, 0.5, -0.25], scale: [1.5, 1.5, 1.5] }, true);
  session = useModelingStore.getState().sessions[sessionId];
  const moved = session.nodes.find((n) => n.id === ids[0]);
  assert.deepEqual(moved.transform.position, [1.25, 0.5, -0.25]);
  assert.deepEqual(moved.transform.scale, [1.5, 1.5, 1.5]);

  // Undo transform -> reverts to [0, 0, 0] (the snapshot before transform)
  store.undo();
  session = useModelingStore.getState().sessions[sessionId];
  const reverted = session.nodes.find((n) => n.id === ids[0]);
  assert.deepEqual(reverted.transform.position, [0, 0, 0]);
  assert.deepEqual(reverted.transform.scale, [1, 1, 1]);

  // Redo transform -> reapplies [1.25, 0.5, -0.25]
  store.redo();
  session = useModelingStore.getState().sessions[sessionId];
  const reapplied = session.nodes.find((n) => n.id === ids[0]);
  assert.deepEqual(reapplied.transform.position, [1.25, 0.5, -0.25]);
  assert.deepEqual(reapplied.transform.scale, [1.5, 1.5, 1.5]);

  // Reset transform & delete
  store.setSelectedNodes([ids[0]]);
  store.resetSelectedTransform();
  session = useModelingStore.getState().sessions[sessionId];
  assert.deepEqual(session.nodes.find((n) => n.id === ids[0]).transform, createDefaultTransform());

  store.deleteSelectedNodes();
  session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes.length, 5);
  assert.equal(session.nodes.some((n) => n.id === ids[0]), false);

  store.undo();
  session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes.length, 6);
  assert.equal(session.nodes.some((n) => n.id === ids[0]), true);
});

test('useModelingStore: preview/apply/cancel lifecycle and sculpt mesh undo/redo', () => {
  const sessionId = 'test-preview-sculpt';
  resetAllSessions(sessionId);
  const store = useModelingStore.getState();

  const sphereId = store.addPrimitive('sphere');
  const boxId = store.addPrimitive('box');
  const sphereMesh = primitiveToMeshBuffer('sphere', { radius: 0.45 });
  const combinedMesh = primitiveToMeshBuffer('box', { width: 1, height: 1, depth: 1 });

  // Preview -> Cancel leaves nodes untouched
  store.setPendingPreview({
    op: { kind: 'sdf_combine', op: 'smooth_union', smoothness: 0.2, targetIds: [sphereId, boxId] },
    mesh: combinedMesh,
    uvsInvalidated: true,
    uvInvalidationReason: 'SDF remesh',
    engine: 'worker-sdf',
  });
  assert.ok(useModelingStore.getState().sessions[sessionId].pendingPreview);
  store.cancelPreview();
  let session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.pendingPreview, null);
  assert.equal(session.nodes.length, 2);

  // Preview -> Apply creates sdf_blend node and removes primitive sources
  store.setPendingPreview({
    op: { kind: 'sdf_combine', op: 'smooth_union', smoothness: 0.2, targetIds: [sphereId, boxId] },
    mesh: combinedMesh,
    uvsInvalidated: true,
    uvInvalidationReason: 'SDF remesh',
    engine: 'worker-sdf',
  });
  store.applyPreview();
  session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.pendingPreview, null);
  assert.equal(session.nodes.length, 1);
  assert.equal(session.nodes[0].kind, 'sdf_blend');
  assert.equal(session.nodes[0].uvsInvalidated, true);
  const blendId = session.nodes[0].id;

  // Sculpt stroke updates mesh and pushes undo snapshot
  const sculpted = cloneMeshBufferData(sphereMesh);
  sculpted.positions[0] += 0.25;
  store.updateNodeMesh(blendId, sculpted, 'Sculpt draw');
  session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes[0].mesh.positions[0], sculpted.positions[0]);

  // Undo sculpt stroke restores combinedMesh
  store.undo();
  session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes[0].mesh.positions[0], combinedMesh.positions[0]);

  // Undo SDF combine restores sphere + box
  store.undo();
  session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes.length, 2);
  assert.equal(session.nodes[0].kind, 'primitive');
  assert.equal(session.nodes[1].kind, 'primitive');

  // Redo twice brings back SDF blend + sculpt stroke
  store.redo();
  store.redo();
  session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes.length, 1);
  assert.equal(session.nodes[0].kind, 'sdf_blend');
  assert.equal(session.nodes[0].mesh.positions[0], sculpted.positions[0]);
});

test('useModelingStore: unified undo/redo coordinates sculptRef bridge strokes', () => {
  const sessionId = 'test-sculpt-bridge';
  resetAllSessions(sessionId);
  const store = useModelingStore.getState();

  let bridgeLevel = 0;
  let maxBridgeLevel = 0;
  store.registerSculptBridge(sessionId, {
    undo: () => {
      if (bridgeLevel > 0) bridgeLevel -= 1;
    },
    redo: () => {
      if (bridgeLevel < maxBridgeLevel) bridgeLevel += 1;
    },
    canUndo: () => bridgeLevel > 0,
    canRedo: () => bridgeLevel < maxBridgeLevel,
  });

  store.addPrimitive('sphere');
  bridgeLevel = 1;
  maxBridgeLevel = 1;
  store.recordSculptRefStroke('AI mesh sculpt');

  assert.equal(useModelingStore.getState().sessions[sessionId].history.index, 2);
  store.undo();
  assert.equal(bridgeLevel, 0);
  assert.equal(useModelingStore.getState().sessions[sessionId].history.index, 1);

  store.redo();
  assert.equal(bridgeLevel, 1);
  assert.equal(useModelingStore.getState().sessions[sessionId].history.index, 2);

  store.registerSculptBridge(sessionId, null);
});

test('non-destructive original-model preservation: imported_mesh is never mutated or deleted', () => {
  const sessionId = 'test-non-destructive';
  resetAllSessions(sessionId);
  const store = useModelingStore.getState();

  store.syncImportedMesh(sessionId, {
    sourceUrl: 'https://example.invalid/original-ai.glb',
    sourceMeshId: 'ai-mesh-1',
    hasTexture: true,
    name: 'AI Robot',
  });

  let session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes.length, 1);
  const imported = session.nodes[0];
  assert.equal(imported.kind, 'imported_mesh');
  assert.equal(imported.visible, true);

  // Deleting selected imported_mesh hides it instead of removing it
  store.selectNode(imported.id);
  store.deleteSelectedNodes();
  session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes.length, 1);
  assert.equal(session.nodes[0].id, imported.id);
  assert.equal(session.nodes[0].visible, false);

  store.undo();
  session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes[0].visible, true);

  // Plane cut on imported_mesh hides original and emits a boolean_result node
  const cutMesh = primitiveToMeshBuffer('box', { width: 0.5, height: 0.5, depth: 0.5 });
  store.setPendingPreview({
    op: { kind: 'plane_cut', axis: 'y', offset: 0, flip: false, targetId: imported.id },
    mesh: cutMesh,
    uvsInvalidated: true,
    uvInvalidationReason: 'Plane cut',
    engine: 'manifold-wasm',
  });
  store.applyPreview();
  session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes.length, 2);
  const origAfterCut = session.nodes.find((n) => n.id === imported.id);
  const cutResult = session.nodes.find((n) => n.kind === 'boolean_result');
  assert.ok(origAfterCut);
  assert.equal(origAfterCut.visible, false);
  assert.equal(origAfterCut.sourceUrl, 'https://example.invalid/original-ai.glb');
  assert.ok(cutResult);
  assert.equal(cutResult.uvsInvalidated, true);

  // Undo restores original visibility and removes derived node
  store.undo();
  session = useModelingStore.getState().sessions[sessionId];
  assert.equal(session.nodes.length, 1);
  assert.equal(session.nodes[0].visible, true);
});

test('Single vs Batch session isolation: switching sessions keeps scenes, tools, and history independent', () => {
  const singleId = 'single-mesh-1';
  const batchA = 'batch-group-item-a';
  const batchB = 'batch-group-item-b';
  resetAllSessions(singleId);
  resetAllSessions(batchA);
  resetAllSessions(batchB);

  const store = useModelingStore.getState();

  store.setActiveSession(singleId);
  store.setActiveTool('add_shape');
  const singleSphere = store.addPrimitive('sphere');
  // Adding a shape from add_shape transitions activeTool to transform
  assert.equal(useModelingStore.getState().sessions[singleId].activeTool, 'transform');
  store.setActiveTool('sculpt');

  store.setActiveSession(batchA);
  store.syncImportedMesh(batchA, {
    sourceUrl: 'https://example.invalid/batch-a.glb',
    hasTexture: false,
    name: 'Batch A',
  });
  store.setActiveTool('transform');
  const boxA = store.addPrimitive('box');

  store.setActiveSession(batchB);
  store.syncImportedMesh(batchB, {
    sourceUrl: 'https://example.invalid/batch-b.glb',
    hasTexture: true,
    name: 'Batch B',
  });
  store.setActiveTool('cut');

  // Verify each session retained its own isolated state
  const state = useModelingStore.getState();
  assert.equal(state.sessions[singleId].nodes.length, 1);
  assert.equal(state.sessions[singleId].nodes[0].id, singleSphere);
  assert.equal(state.sessions[singleId].activeTool, 'sculpt');

  assert.equal(state.sessions[batchA].nodes.length, 2);
  assert.equal(state.sessions[batchA].nodes[1].id, boxA);
  assert.equal(state.sessions[batchA].activeTool, 'transform');

  assert.equal(state.sessions[batchB].nodes.length, 1);
  assert.equal(state.sessions[batchB].nodes[0].kind, 'imported_mesh');
  assert.equal(state.sessions[batchB].activeTool, 'cut');

  // Undo in batchA does not affect singleId or batchB
  store.setActiveSession(batchA);
  store.undo();
  assert.equal(useModelingStore.getState().sessions[batchA].nodes.length, 1);
  assert.equal(useModelingStore.getState().sessions[singleId].nodes.length, 1);
});

test('scenePersistence: primitive BufferGeometry round-trip and bounds computation', () => {
  for (const [kind, params] of [
    ['sphere', { radius: 0.45 }],
    ['box', { width: 0.8, height: 0.6, depth: 0.4 }],
    ['cylinder', { radiusTop: 0.3, radiusBottom: 0.3, height: 0.9 }],
    ['capsule', { radius: 0.25, length: 0.5 }],
    ['cone', { radius: 0.35, height: 0.8 }],
    ['torus', { majorRadius: 0.4, minorRadius: 0.12 }],
  ]) {
    const mesh = primitiveToMeshBuffer(kind, params);
    assert.ok(mesh.positions.length > 0, `${kind} positions non-empty`);
    assert.ok(mesh.indices.length > 0, `${kind} indices non-empty`);
    assert.equal(mesh.normals.length, mesh.positions.length, `${kind} normals match positions`);

    const geo = meshDataToBufferGeometry(mesh);
    const roundTrip = bufferGeometryToMeshData(geo);
    geo.dispose();
    assert.equal(roundTrip.positions.length, mesh.positions.length);

    const cloned = cloneMeshBufferData(mesh);
    cloned.positions[0] += 99;
    assert.notEqual(cloned.positions[0], mesh.positions[0]);

    const bounds = computeMeshBounds(mesh.positions);
    assert.ok(bounds.boundsMax[0] > bounds.boundsMin[0]);
  }
});

test('SDF primitive and smooth-blend math (worker/TS fallback)', async () => {
  assert.ok(existsSync(SDF_ENGINE_PATH), 'engines/sdfEngine.ts must exist');
  const { sdfEngine } = await import(SDF_ENGINE_PATH.href);
  const operands = [
    {
      id: 'op-sphere',
      kind: 'primitive',
      primitive: 'sphere',
      params: { radius: 0.45 },
      transform: { position: [-0.2, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    },
    {
      id: 'op-box',
      kind: 'primitive',
      primitive: 'box',
      params: { width: 0.7, height: 0.7, depth: 0.7 },
      transform: { position: [0.25, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    },
  ];

  const preview = await sdfEngine.previewSdfCombine(operands, 'smooth_union', 0.2);
  assert.ok(preview.mesh.positions.length >= 9, 'preview SDF produced vertices');
  assert.ok(preview.mesh.indices.length >= 3, 'preview SDF produced triangles');
  assert.equal(preview.mesh.normals.length, preview.mesh.positions.length);
  assert.equal(preview.uvsInvalidated, true);
  assert.ok(preview.boundsMin[0] < 0 && preview.boundsMax[0] > 0);

  const sub = await sdfEngine.evaluateSdf(operands, 'smooth_subtract', 0.15, 'preview');
  assert.ok(sub.mesh.positions.length > 0);

  // AbortSignal cancellation check
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => sdfEngine.previewSdfCombine(operands, 'smooth_union', 0.2, controller.signal),
    (err) => isAbortError(err)
  );
});

test('Boolean & repair TS/WASM fallback engines and geometryAdapter', async () => {
  assert.ok(existsSync(BOOLEAN_ENGINE_PATH), 'engines/booleanEngine.ts must exist');
  assert.ok(existsSync(REPAIR_ENGINE_PATH), 'engines/repairEngine.ts must exist');
  const { booleanEngine } = await import(BOOLEAN_ENGINE_PATH.href);
  const { repairEngine } = await import(REPAIR_ENGINE_PATH.href);

  const boxA = primitiveToMeshBuffer('box', { width: 0.8, height: 0.8, depth: 0.8 }, {
    position: [-0.15, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
  });
  const boxB = primitiveToMeshBuffer('box', { width: 0.8, height: 0.8, depth: 0.8 }, {
    position: [0.15, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
  });

  const unionRes = await booleanEngine.booleanOp('union', boxA, boxB);
  assert.ok(unionRes.mesh.positions.length > 0);
  assert.ok(unionRes.mesh.indices.length > 0);
  assert.equal(typeof unionRes.uvsInvalidated, 'boolean');

  const cutRes = await booleanEngine.planeCut(boxA, 'y', 0, false);
  assert.ok(cutRes.mesh.positions.length > 0);
  assert.ok(cutRes.boundsMax[1] <= 0.05, 'cut at y=0 removes +Y half');

  const report = await repairEngine.validateMesh(boxA);
  assert.equal(report.watertight, true);
  assert.equal(report.nonManifoldEdges, 0);
  assert.ok(report.triangleCount > 0);

  // Broken mesh with an open triangle
  const brokenGeo = new THREE.BufferGeometry();
  brokenGeo.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3)
  );
  brokenGeo.setIndex([0, 1, 2]);
  const brokenMesh = bufferGeometryToMeshData(brokenGeo);
  brokenGeo.dispose();

  const brokenReport = await repairEngine.validateMesh(brokenMesh);
  assert.equal(brokenReport.watertight, false);
  assert.ok(brokenReport.boundaryEdges > 0);

  const repaired = await repairEngine.repairMesh(boxA, 'auto_level');
  assert.ok(repaired.mesh.positions.length > 0);
  assert.ok(repaired.boundsMin[1] >= -0.01, 'auto_level places minY near 0');

  // Verify geometryAdapter exports work in browser/Node fallback mode
  const adapterReport = await geometryAdapter.validateMesh(boxA);
  assert.equal(adapterReport.watertight, true);
});
