import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const exports = {};
vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/components/fusionCompletion.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports });
const policy = exports.fusionCompletionPolicy;

test('Fusion 2.5 fallback activates its source with an explicit no-fusion explanation', () => {
  const result = policy({ regional_fusion: { revision: 'fusion-2.5-surface-transfer-v1', decision: 'preserved',
    summary: 'Fusion 2.5 did not combine geometry: uncertain angles' } }, false);
  assert.equal(result.activate, true);
  assert.match(result.message, /did not combine geometry/);
});

test('normal preserved-source result activates without claiming accepted assembly', () => {
  const result = policy({ regional_fusion: { decision: 'preserved' } }, false);
  assert.equal(result.activate, true);
  assert.equal(result.message, 'Registered source preserved.');
  assert.equal(policy({ regional_fusion: { decision: 'preserved' } }, true).activate, false);
});

test('cached reassembly preserves active model for rejection or unreadable decisions', () => {
  for (const document of [{}, { regional_fusion: {} }, { regional_fusion: { decision: 'rejected' } }, { regional_fusion: { decision: 'candidate_only' } }]) {
    assert.equal(policy(document, true).activate, false);
  }
});
test('initial rejected assembly displays its labelled original fallback', () => {
  const result = policy({ regional_fusion: { decision: 'rejected' } }, false);
  assert.equal(result.activate, true);
  assert.match(result.message, /multi-view assembly was not applied/);
});
test('explicit selection requires candidate-only completion and accepted assembly is eligible', () => {
  assert.equal(policy({ regional_fusion: { decision: 'accepted' } }, true).activate, true);
  assert.equal(policy({ regional_fusion: { decision: 'candidate_only' } }, true, 'use_candidate').activate, true);
  assert.equal(policy({ regional_fusion: { decision: 'rejected' } }, true, 'use_candidate').activate, false);
});

function completion(context) {
  const source = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('App.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let initializer;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'handleGenerationComplete') initializer = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.ok(initializer);
  const sandbox = { useCallback: fn => fn, fusionCompletionPolicy: policy, API: 'http://fixture', ...context };
  const session = { id: 'fixture', runtime: { completing: false } };
  sandbox.projectSessions = { forJob: id => context.activeMeshJobRef.current === id ? session : undefined,
    capture: () => ({ ...context, session, project: context.useProjectStore }), finish() { session.runtime.completing = false; } };
  sandbox.useProjectSessions = { getState: () => ({ activeId: 'fixture' }) };
  sandbox.AbortSignal = AbortSignal;
  vm.runInNewContext(ts.transpileModule(`globalThis.handler = ${initializer.getText(ast)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, sandbox);
  return sandbox.handler;
}

test('material failure stays visible after geometry completes and is saved in version provenance', async () => {
  let state = { view: 'generating' };
  let provenance;
  const handler = completion({
    meshRequestRef: { current: { generation: { semantic_materials: true } } },
    activeMeshJobRef: { current: 'job' }, isGeneratingRef: { current: true },
    fetch: async () => ({ headers: { get: () => '123' } }),
    showToast() {}, setState: update => { state = update(state); }, setTimeout() {},
    useProjectStore: { getState: () => ({ recordMeshVersion(...args) { provenance = args[5]; } }) },
  });
  await handler('geometry.glb', 'job', { semantic_materials: { applied: false, error: 'Insufficient RAM' } });
  assert.equal(state.view, 'viewport');
  assert.match(state.error, /Materials are missing.*Insufficient RAM/);
  assert.equal(provenance.generation.material_report.semantic_materials.applied, false);
});

test('actual completion callback keeps current GLB and history after rejected cached job', async () => {
  let state = { view: 'viewport', glbUrl: 'best.glb', isRegenerating: true };
  let recorded = 0;
  const handler = completion({
    meshRequestRef: { current: { generation: { reconstruction_id: 'new', pipeline: 'fusion-evidence-v1', cached_fusion_only: true } } },
    activeMeshJobRef: { current: 'job' }, isGeneratingRef: { current: true },
    fetch: async () => ({ ok: true, json: async () => ({ regional_fusion: { decision: 'rejected', rejection_reasons: ['seam'] } }) }),
    showToast() {}, setState: update => { state = update(state); },
    useProjectStore: { getState: () => ({ recordMeshVersion() { recorded++; } }) },
  });
  await handler('bad.glb', 'job');
  assert.equal(state.glbUrl, 'best.glb');
  assert.equal(recorded, 0);
  assert.equal(state.isRegenerating, false);
  assert.equal(state.fusionAttemptId, 'new');
});

test('actual completion callback does not promote missing metadata or a cancelled job in either engine', async () => {
  for (const [cancelled, pipeline] of [[false, 'fusion-evidence-v1'], [true, 'fusion-evidence-v1'],
    [false, 'fusion-2.5-surface-transfer-v1'], [true, 'fusion-2.5-surface-transfer-v1']]) {
    let state = { view: 'viewport', glbUrl: 'best.glb', isRegenerating: true };
    let recorded = 0;
    const activeMeshJobRef = { current: 'job' };
    const handler = completion({
      meshRequestRef: { current: { generation: { reconstruction_id: 'new', pipeline, cached_fusion_only: true } } },
      activeMeshJobRef, isGeneratingRef: { current: true },
      fetch: async () => { if (cancelled) activeMeshJobRef.current = null; throw new Error('offline'); },
      showToast() {}, setState: update => { state = update(state); },
      useProjectStore: { getState: () => ({ recordMeshVersion() { recorded++; } }) },
    });
    await handler('bad.glb', 'job');
    assert.equal(state.glbUrl, 'best.glb');
    assert.equal(recorded, 0);
  }
});

test('actual completion callback records explicitly selected candidate after verification', async () => {
  let state = { view: 'viewport', glbUrl: 'old.glb', isRegenerating: true };
  const versions = [];
  const handler = completion({
    meshRequestRef: { current: { generation: { reconstruction_id: 'new', pipeline: 'fusion-evidence-v1', cached_fusion_only: true, cached_fusion_action: 'use_candidate' } } },
    activeMeshJobRef: { current: 'job' }, isGeneratingRef: { current: true },
    fetch: async (url, options) => options?.method === 'HEAD' ? { headers: { get: () => '123' } } :
      { ok: true, json: async () => ({ regional_fusion: { decision: 'candidate_only' } }) },
    showToast() {}, setState: update => { state = update(state); }, setTimeout() {},
    useProjectStore: { getState: () => ({ recordMeshVersion(url) { versions.push(url); } }) },
  });
  await handler('selected.glb', 'job');
  assert.deepEqual(versions, ['selected.glb']);
  assert.equal(state.glbUrl, 'selected.glb');
});

test('actual completion callback activates normal preserved output and records its history', async () => {
  let state = { view: 'generating', glbUrl: 'old.glb', isRegenerating: false };
  const versions = [];
  const messages = [];
  const handler = completion({
    meshRequestRef: { current: { generation: { reconstruction_id: 'new', pipeline: 'fusion-evidence-v1' } } },
    activeMeshJobRef: { current: 'job' }, isGeneratingRef: { current: true },
    fetch: async (url, options) => options?.method === 'HEAD' ? { headers: { get: () => '123' } } :
      { ok: true, json: async () => ({ regional_fusion: { decision: 'preserved' } }) },
    showToast: message => messages.push(message), setState: update => { state = update(state); }, setTimeout() {},
    useProjectStore: { getState: () => ({ recordMeshVersion(url) { versions.push(url); } }) },
  });
  await handler('preserved.glb', 'job');
  assert.deepEqual(versions, ['preserved.glb']);
  assert.equal(state.glbUrl, 'preserved.glb');
  assert.ok(messages.every(message => !String(message).includes('incomplete')));
});
