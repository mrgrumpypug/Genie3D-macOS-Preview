import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';

const compile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const stages = {};
vm.runInNewContext(compile(readFileSync(new URL('../src/features/navigation/stages.ts', import.meta.url), 'utf8')), { exports: stages });
const context = (kind, current, more = {}) => ({ kind, current, preparation: true, result: true, review: true, queue: true, ...more });
const destinations = value => JSON.parse(JSON.stringify(stages.stageDestinations(value)));

test('arrows follow available stages without a visit history or generation action', () => {
  for (const [kind, chain] of [
    ['single', ['image', 'model']], ['multi', ['photos', 'model']],
    ['cutter', ['cutter', 'cutter-preview']], ['batch', ['batch-review', 'batch-queue']],
  ]) {
    assert.deepEqual(destinations(context(kind, 'composer')), { back: null, forward: chain[0] });
    for (let i = 0; i < chain.length; i++) assert.deepEqual(destinations(context(kind, chain[i])), { back: chain[i - 1] ?? null, forward: chain[i + 1] ?? null });
  }
  assert.deepEqual(destinations(context('single', 'composer', { preparation: false })), { back: null, forward: 'model' });
  assert.deepEqual(destinations(context('single', 'model', { preparation: false })), { back: null, forward: null });
  assert.deepEqual(destinations(context('single', 'model', { preparation: false, result: false })), { back: null, forward: null });
  assert.deepEqual(destinations(context('multi', 'photos', { result: false })), { back: null, forward: null });
  assert.deepEqual(destinations(context('batch', 'batch-review', { queue: false })), { back: 'composer', forward: null });
  assert.deepEqual(destinations(context('batch', 'batch-queue', { review: false })), { back: null, forward: null });
  assert.deepEqual(destinations(context('cutter', 'cutter', { result: false })), { back: null, forward: null });
  assert.deepEqual(destinations(context('single', 'composer', { preparation: false, result: false })), { back: null, forward: null });
});

test('side views return to their owner and unavailable preview can still go Back', () => {
  assert.deepEqual(destinations(context('cutter', 'composer', { sideView: true, owner: 'cutter-preview' })), { back: 'cutter-preview', forward: null });
  assert.deepEqual(destinations(context('cutter', 'cutter-preview', { result: false })), { back: 'cutter', forward: null });
  assert.deepEqual(destinations(context('single', 'image', { blocked: 'Saving' })), { back: null, forward: null });
});

test('stage dispatcher serializes clicks, uses live destinations and reports failed preservation', async () => {
  const exports = {};
  vm.runInNewContext(compile(readFileSync(new URL('../src/features/navigation/store.ts', import.meta.url), 'utf8')), {
    exports, require: name => name === 'zustand' ? { create } : name === './stages' ? stages : {},
  });
  const store = exports.useStageNavigation;
  let release, calls = 0, current = 'image';
  store.setState({ back: 'composer', forward: 'model', transition: async target => { calls++; await new Promise(done => release = done); current = target; } });
  const pending = store.getState().go(1);
  await store.getState().go(-1);
  assert.equal(calls, 1); assert.equal(store.getState().busy, true); assert.equal(current, 'image');
  release(); await pending; assert.equal(current, 'model');
  store.setState({ transition: async () => { throw Error('Could not save edits'); } });
  await store.getState().go(-1);
  assert.equal(current, 'model'); assert.match(store.getState().error, /Could not save/); assert.equal(store.getState().busy, false);
  store.setState({ back: null, transition: async () => { calls++; } });
  await store.getState().go(-1); assert.equal(calls, 1);
});

function appTransition(overrides = {}) {
  const text = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('App.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression;
  function visit(node) { if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'navigateStage') expression = node.initializer.getText(ast); ts.forEachChild(node, visit); }
  visit(ast); assert.ok(expression);
  const events = [];
  const project = { conceptIterations: [{ id: 'c1', blob: new Blob(['image']), url: 'blob:concept', prompt: 'source' }], activeConceptId: 'c1',
    meshVersions: [{ id: 'm1', glbUrl: 'blob:original', editedUrl: 'blob:edited', generation: {} }], activeMeshId: 'm1',
    multiFiles: [new File(['photo'], 'a.png')], cutterProject: {}, documentSessionId: 'same-session', closeHub: () => events.push('close hub') };
  let state = { view: 'viewport' };
  const noop = () => {};
  const sandbox = { File, Error, useProjectStore: { getState: () => project }, useProjectExplorer: { getState: () => ({ error: 'Snapshot failed' }) },
    useProjectSessions: { getState: () => ({ activeId: 'session-one' }) }, activeSession: { id: 'session-one' },
    activeBatchGroup: { id: 'queue', items: [] }, setActiveBatchGroup: noop, setActiveBatchItemId: noop, selectActiveBatchJob: items => items[0],
    stageContext: { blocked: '' }, isGeneratingRef: { current: false }, state,
    cutterNavigation: { canPreview: true, show: view => events.push(view) },
    batchGroupId: 'queue', batchDraftRef: { current: { id: 'draft' } }, batchReviewOpen: false, batchOpen: false,
    closeBatchReview: noop, closeBatch: noop, setCookieCutterOpen: noop, setCookieCutterSession: noop, setCookieCutterSelected: noop,
    setBatchSelected: noop, setBatchReviewOpen: noop, setBatchGroupId: noop, setBatchOpen: noop,
    setState: update => { state = update(state); events.push('change view'); },
    runProjectNavigation: async action => { events.push('preserve'); await action(); return true; },
    sideView: false, currentStage: 'model', conceptEpochRef: { current: 0 }, API: 'fixture', fetch: async () => { events.push('unload'); },
    ...overrides,
  };
  vm.runInNewContext(compile(`exports.navigate = ${expression};`), { ...sandbox, exports: sandbox });
  return { navigate: sandbox.navigate, project, events, state: () => state };
}

test('actual App transition preserves before committing and retains selected edited assets', async () => {
  const h = appTransition(); await h.navigate('model');
  assert.equal(h.state().glbUrl, 'blob:edited'); assert.equal(h.project.activeMeshId, 'm1');
  assert.equal(h.events[0], 'preserve');
  const image = appTransition(); await image.navigate('image');
  assert.equal(image.state().view, 'segment'); assert.equal(image.state().explorerTarget.id, 'c1');
  assert.equal(image.project.activeConceptId, 'c1');
  const photo = appTransition(); await photo.navigate('photos');
  assert.equal(photo.state().multiFiles, photo.project.multiFiles); assert.equal(photo.state().view, 'multi');
});

test('missing queue must load successfully before the App changes view; late receipts cannot cross sessions', async () => {
  const failed = appTransition({ activeBatchGroup: null, batchRequest: async () => { throw Error('Queue missing'); } });
  await assert.rejects(failed.navigate('batch-queue'), /Queue missing/); assert.deepEqual(failed.events, []);
  let resolve, activeId = 'session-one', loaded;
  const delayed = appTransition({ activeBatchGroup: null,
    useProjectSessions: { getState: () => ({ activeId }) },
    batchRequest: () => new Promise(done => { resolve = done; }), setActiveBatchGroup: group => { loaded = group; },
  });
  const request = delayed.navigate('batch-queue'); activeId = 'session-two'; resolve({ id: 'queue', items: [] });
  await assert.rejects(request, /active project changed/); assert.equal(loaded, undefined); assert.deepEqual(delayed.events, []);
  const valid = appTransition({ activeBatchGroup: null, batchRequest: async () => ({ id: 'queue', items: [] }), setActiveBatchGroup: group => { loaded = group; } });
  await valid.navigate('batch-queue'); assert.equal(loaded.id, 'queue'); assert.equal(valid.state().view, 'viewport');
});

test('a failed old-scope navigation cannot change the new project dispatcher', async () => {
  const exports = {};
  vm.runInNewContext(compile(readFileSync(new URL('../src/features/navigation/store.ts', import.meta.url), 'utf8')), {
    exports, require: name => name === 'zustand' ? { create } : name === './stages' ? stages : {},
  });
  const store = exports.useStageNavigation; let reject;
  store.setState({ scope: 'old', forward: 'batch-queue', transition: () => new Promise((_, fail) => { reject = fail; }) });
  const pending = store.getState().go(1);
  store.setState({ scope: 'new', forward: null, back: null, busy: true, error: '' });
  reject(Error('Old queue failed')); await pending;
  assert.equal(store.getState().error, ''); assert.equal(store.getState().busy, true); assert.equal(store.getState().forward, null);
});

test('actual App does not close overlays or change stage on snapshot failure or missing destination', async () => {
  const h = appTransition({ runProjectNavigation: async () => false });
  await assert.rejects(h.navigate('composer'), /Snapshot failed/); assert.equal(h.state().view, 'viewport'); assert.deepEqual(h.events, []);
  const missing = appTransition({ cutterNavigation: { canPreview: false } });
  await assert.rejects(missing.navigate('cutter-preview'), /not available/); assert.deepEqual(missing.events, []);
  const save = appTransition({ stageContext: { blocked: 'Saving project' } });
  await assert.rejects(save.navigate('composer'), /Saving/); assert.deepEqual(save.events, []);
});

test('actual App opens existing cutter and batch stages without generating or replacing projects', async () => {
  const cutter = appTransition(); await cutter.navigate('cutter-preview'); assert.ok(cutter.events.includes('preview'));
  const batch = appTransition(); await batch.navigate('batch-review'); assert.equal(batch.state().view, 'drop');
  assert.equal(batch.project.documentSessionId, 'same-session');
});

test('actual App uses the preserved mesh snapshot and refuses a project replaced during preservation', async () => {
  let h;
  h = appTransition({ runProjectNavigation: async action => {
    h.project.meshVersions = [{ ...h.project.meshVersions[0], editedUrl: 'blob:fresh-snapshot' }];
    await action(); return true;
  } });
  await h.navigate('model'); assert.equal(h.state().glbUrl, 'blob:fresh-snapshot');
  let live, changed;
  changed = appTransition({ useProjectStore: { getState: () => live }, runProjectNavigation: async action => {
    live = { ...changed.project, documentSessionId: 'replacement' }; await action(); return true;
  } });
  live = changed.project;
  await assert.rejects(changed.navigate('composer'), /active project changed/);
  assert.equal(changed.state().view, 'viewport'); assert.deepEqual(changed.events, []);
});
