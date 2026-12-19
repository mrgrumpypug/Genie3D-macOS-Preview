import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';
import * as THREE from 'three';

const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function project(fetch = async () => { throw new Error('Unexpected HTTP request'); }) {
  const exports = {};
  vm.runInNewContext(compile('../src/store/useProjectStore.ts'), { exports, Blob, File, URL, FormData, fetch,
    Uint8Array, crypto, Date, setTimeout: () => {}, console: { warn() {}, error() {} },
    require: name => name === 'zustand' ? { create } : name.includes('useProjectLibraryStore')
      ? { useProjectLibraryStore: { getState: () => ({ remember() {} }) } }
      : name.includes('useMediaLibraryStore') ? { useMediaLibraryStore: { getState: () => ({ refresh: async () => {} }) } }
      : { isTauri: () => false },
  });
  return exports.useProjectStore;
}
function callback(path, name, context) {
  const text = readFileSync(new URL(path, import.meta.url), 'utf8');
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let declaration;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) declaration = node;
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(declaration, name);
  const sandbox = { useCallback: fn => fn, photogrammetrySelected: false, legacyGeneration: false, needsToolChoice: false, MAX_IMAGES: 20, ...context };
  vm.runInNewContext(ts.transpileModule(`globalThis.handler = ${declaration.initializer.getText(source)}`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, sandbox);
  return sandbox.handler;
}

test('New project exits Cookie cutter only when the project guard accepts', () => {
  let app = { view: 'drop', selectedModelId: 'chosen-model' };
  let cutterOpen = true, cutterSelected = true, staged = [new File(['photo'], 'cutter.png')];
  let input = { file: staged[0] }, pending, cleared = 0, saving = false;
  const draft = JSON.stringify({ name: 'Saved cutter', points: [[0, 0], [1, 0], [0, 1]] });
  const storage = new Map([['genie3d:cookie-cutter:v1', draft]]);
  const store = { getState: () => ({ isSaving: saving,
    clearProjectSession: () => { cleared++; },
    requestAction: (_reason, action) => { pending = action; return Promise.resolve(false); },
  }) };
  const setState = update => { app = update(app); };
  const resetWorkspace = callback('../src/App.tsx', 'resetWorkspace', {
    setBatchOpen() {}, setBatchReviewOpen() {}, setBatchSelected() {},
    setPhotogrammetrySelected() {},
    companionWorkspace: { clearSubmissionGuard() {} },
    conceptEpochRef: { current: 0 }, meshEpochRef: { current: 0 },
    activeMeshJobRef: { current: null }, isGeneratingRef: { current: false }, interruptedJobRef: { current: null },
    useProjectStore: store, setState, setGenerationProgress() {},
    setCookieCutterOpen: value => { cutterOpen = value; },
    setCookieCutterSession() {},
    setCookieCutterSelected: value => { cutterSelected = value; },
    setCookieCutterStagedFiles: value => { staged = value; },
    setCookieCutterInput: value => { input = value; },
    localStorage: { getItem: key => storage.get(key) },
  });
  const start = callback('../src/App.tsx', 'handleStartNew', { useProjectStore: store, resetWorkspace, setState });
  start();
  assert.equal(cutterOpen, true, 'awaiting/canceled guard must preserve the editor');
  assert.equal(staged.length, 1);
  assert.equal(cleared, 0);
  pending();
  assert.equal(cutterOpen, false, 'accepted New project must reveal the start screen');
  assert.equal(cutterSelected, false);
  assert.equal(staged.length, 0);
  assert.equal(input, undefined);
  assert.equal(cleared, 1);
  assert.equal(app.view, 'drop');
  assert.equal(app.selectedModelId, 'chosen-model');
  assert.equal(storage.get('genie3d:cookie-cutter:v1'), draft);
  pending = undefined; saving = true; start();
  assert.equal(pending, undefined, 'New project must still refuse to reset while saving');
  assert.match(app.error, /finish saving/);
});

test('original photo intake and automatic mask snapshots are clean; edits, rename and generated results warn', () => {
  const store = project();
  const state = () => store.getState();
  const file = new File(['original'], 'photo.png');
  state().setProjectName('photo', false);
  state().setSourceAsset({ file });
  state().recordConceptIteration(file, 'blob:original', undefined, undefined, 'imported');
  const id = state().activeConceptId;
  state().updateConceptMask(id, new Blob(['automatic']), 'blob:auto', undefined, false);
  state().setMultiFiles([file]);
  assert.equal(state().isDirty, false);
  assert.equal(state().currentRevision, 0);
  state().updateConceptMask('missing', new Blob(['late']), 'blob:late');
  assert.equal(state().isDirty, false);
  state().updateConceptMask(id, new Blob(['manual']), 'blob:manual');
  assert.equal(state().isDirty, true);
  state().markClean();
  state().setProjectName('photo');
  assert.equal(state().isDirty, false);
  state().setProjectName('Renamed');
  assert.equal(state().isDirty, true);
  state().markClean();
  state().recordConceptIteration(new Blob(['generated']), 'blob:new', 'chair', undefined, 'generated');
  assert.equal(state().isDirty, true);
});

test('actual mask preservation ignores navigation and ineffective gestures, but commits manual changes immediately', async () => {
  const store = project();
  store.getState().recordConceptIteration(new Blob(['photo']), 'blob:photo', undefined, undefined, 'imported');
  const activeConceptId = store.getState().activeConceptId;
  let pixels = new Uint8ClampedArray([20, 30, 40, 0]);
  let writes = 0;
  let complete;
  const context = {
    activeConceptId, useProjectStore: store, URL, maskReadyRef: { current: true },
    updateConceptMask: store.getState().updateConceptMask,
    maskCanvasRef: { current: { width: 1, height: 1, getContext: () => ({ getImageData: () => ({ data: pixels.slice() }) }),
      toBlob: callback => { writes++; complete = () => callback(new Blob([pixels])); } } },
    maskPixelsRef: { current: { id: activeConceptId, width: 1, height: 1, pixels: pixels.slice() } },
    maskWriteRef: { current: 0 }, pendingMaskRef: { current: Promise.resolve() },
  };
  const preserve = callback('../src/components/SegmentView.tsx', 'preserveMask', context);
  await preserve(false);
  await preserve(true);
  assert.equal(writes, 0);
  assert.equal(store.getState().isDirty, false);
  pixels[3] = 255;
  const pending = preserve(true);
  assert.equal(store.getState().isDirty, true, 'protect before async PNG encoding completes');
  complete(); await pending;
  const revision = store.getState().currentRevision;
  store.getState().markClean();
  pixels[0] = 99; // Selection is alpha, not the image encoder's hidden RGB.
  await preserve(false);
  assert.equal(store.getState().isDirty, false);
  assert.equal(store.getState().currentRevision, revision);
  pixels[3] = 0; // Effective undo remains an edit, even when returning to the original.
  const undo = preserve(true); complete(); await undo;
  assert.equal(store.getState().isDirty, true);
});

test('geometry history rejects no-op commits and protects effective undo and redo', () => {
  const exports = {};
  vm.runInNewContext(compile('../src/features/sculpting/core/SceneHistory.ts'), { exports, require: () => THREE });
  const history = new exports.SceneHistory();
  const scene = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  scene.add(mesh);
  assert.equal(history.record(scene), true);
  mesh.geometry.computeVertexNormals();
  assert.equal(history.record(scene), false);
  assert.equal(history.undo(scene), false);
  const store = project();
  const restore = callback('../src/components/Viewport3D.tsx', 'restoreHistory', {
    scene, sceneHistory: { current: history }, useProjectStore: store, useDevStore: { getState: () => ({ fluidBusy: false }) },
    isDragging: { current: false }, isFinalizing: { current: false }, selectionRef: { current: null },
    meshRef: { current: mesh }, selectMesh() {}, rebuildNeighbors() {}, onHistoryChange() {}, THREE,
  });
  restore('undo'); assert.equal(store.getState().isDirty, false);
  mesh.geometry.getAttribute('position').setX(0, 5);
  assert.equal(history.record(scene), true);
  store.getState().markClean();
  restore('undo'); assert.equal(store.getState().isDirty, true);
  store.getState().markClean();
  restore('redo'); assert.equal(store.getState().isDirty, true);
  history.dispose(); mesh.geometry.dispose(); mesh.material.dispose();
});

test('guard flushes before deciding, Cancel preserves work, and discard runs only the confirmed action', async () => {
  const store = project();
  let actions = 0;
  store.setState({ preserveEditor: async () => { store.getState().incrementRevision(); } });
  const cancelled = store.getState().requestAction('Replace?', () => { actions++; });
  await new Promise(resolve => { const off = store.subscribe(state => { if (state.isCloseGuardOpen) { off(); resolve(); } }); });
  assert.equal(store.getState().isCloseGuardOpen, true);
  assert.equal(await store.getState().requestAction('Duplicate', () => { actions++; }), false);
  store.getState().closeCloseGuard();
  assert.equal(await cancelled, false);
  assert.equal(actions, 0);
  const discarded = store.getState().requestAction('Replace?', () => { actions++; });
  await new Promise(resolve => { const off = store.subscribe(state => { if (state.isCloseGuardOpen) { off(); resolve(); } }); });
  const action = store.getState().pendingCloseAction;
  store.getState().closeCloseGuard(true); action();
  assert.equal(await discarded, true);
  assert.equal(actions, 1);
  assert.equal(store.getState().actionPending, false);
});

test('save flushes first, snapshots review assets, and refuses a backend without review capability', async () => {
  let capable = false;
  let saved;
  const store = project(async (url, options) => {
    if (url.endsWith('/format')) return { ok: true, json: async () => ({ format_version: 2, capabilities: capable ? { photo_review: 1 } : {} }) };
    saved = options.body;
    return { ok: true, json: async () => ({ status: 'ok', manifest: { format_version: 2 } }) };
  });
  const a = new File(['first'], 'same.png'), b = new File(['second'], 'same.png');
  store.getState().setMultiFiles([a, b]);
  await store.getState().setPhotoSelection(a, new File(['auto'], 'cutout.png'), false);
  assert.equal(store.getState().isDirty, false);
  await store.getState().setPhotoSelection(a, new File(['auto'], 'cutout.png'), true);
  assert.equal(store.getState().isDirty, false, 'same result from explicit reselection is ineffective');
  await store.getState().setPhotoSelection(a, new File(['manual'], 'cutout.png'), true);
  assert.equal(store.getState().isDirty, true);
  assert.equal(await store.getState().saveProject(), false);
  assert.equal(saved, undefined);
  assert.equal(store.getState().isDirty, true);
  capable = true;
  store.setState({ preserveEditor: async () => { store.getState().incrementRevision(); } });
  assert.equal(await store.getState().saveProject(), true);
  assert.equal(store.getState().isDirty, false);
  const metadata = JSON.parse(saved.get('project_state_json'));
  assert.equal(metadata.revision, store.getState().savedRevision);
  assert.equal(metadata.photo_review.items.length, 2);
  assert.equal(new Set(metadata.photo_review.items.map(item => item.id)).size, 2);
  assert.equal(await saved.getAll('multi_selection_files')[0].text(), 'manual');
});

test('Save & Close never closes on failure or a newer edit during saving', async () => {
  for (const success of [false, true]) {
    const store = project(); store.getState().incrementRevision();
    let closed = false;
    const save = callback('../src/components/CloseGuard/CloseGuardModal.tsx', 'handleSaveAndClose', {
      useProjectStore: store, saveProject: async () => success,
      closeCloseGuard: () => { closed = true; }, pendingCloseAction: () => assert.fail('must retain document'),
    });
    await save(); assert.equal(closed, false);
  }
});

test('photo review reopens with stable IDs and cutouts; a missing selection retains the previous project', async () => {
  let broken = false;
  const store = project(async (url, options) => {
    if (url.endsWith('/project/import')) return { ok: true, json: async () => ({
      import_id: 'review', file_entries: ['multi/01/same.png', 'multi/02/same.png'],
      project: { name: 'Photo review', revision: 7, concepts: [], meshes: [],
        multi_sources: [{ name: 'same.png', path: 'multi/01/same.png' }, { name: 'same.png', path: 'multi/02/same.png' }],
        photo_review: { schema_version: 1, items: [{ id: 'first', source_index: 0, manual: true, selected_path: 'selection-a' },
          { id: 'second', source_index: 1, manual: false, selected_path: 'selection-b' }] } },
    }) };
    if (options?.method === 'DELETE') return { ok: true };
    const path = new URL(url).searchParams.get('entry');
    return { ok: !(broken && path === 'selection-a'), blob: async () => new Blob([path], { type: 'image/png' }) };
  });
  await store.getState().importProject(new File(['archive'], 'review.genie3d'));
  assert.deepEqual(Array.from(store.getState().photoReviews, item => item.id), ['first', 'second']);
  assert.equal(await store.getState().photoReviews[0].selectedFile.text(), 'selection-a');
  assert.equal(store.getState().photoReviews[0].source, store.getState().multiFiles[0]);
  assert.equal(store.getState().isDirty, false);
  const [reviews] = callback('../src/components/MultiImageInput.tsx', '[reviews, setReviews]', {
    useState: init => [init()], initialAcceptedFiles: store.getState().multiFiles, preparedSelection: undefined,
    useProjectStore: store, freshReview: () => assert.fail('saved selection must be reused'),
  });
  assert.equal(reviews[0].selectedFile, store.getState().photoReviews[0].selectedFile);
  const previous = store.getState().photoReviews;
  broken = true;
  await assert.rejects(store.getState().importProject(new File(['bad'], 'broken.genie3d')));
  assert.equal(store.getState().photoReviews, previous);
});

test('Continue keeps single-image staging until retention succeeds and exposes failures for retry', async () => {
  const staged = [new File(['photo'], 'photo.png')];
  let retained = false, failure = true, error = '', completed = 0;
  const context = { pendingIntake: 0, continuePendingRef: { current: false }, batchSelected: false,
    cookieCutterSelected: false, onOpenCookieCutter() {},
    onMultipleImages() {}, multiViewModelId: 'genie-fusion', onOpenBatch() {},
    stagedFiles: staged, imageIntakeRoute: () => 'single', setPendingIntake() {},
    handleProcessFile: async () => { if (failure) throw new Error('disk full'); retained = true; return true; },
    setStagedFiles: files => { assert.equal(retained, true); assert.equal(files.length, 0); completed++; },
    setStagedPreviews() {}, setSelectedImageIndices() {}, setIntakeError: message => { error = message; },
  };
  const proceed = callback('../src/components/DropZone.tsx', 'handleContinueImages', context);
  await proceed(); assert.equal(completed, 0); assert.match(error, /disk full/);
  failure = false; await proceed(); assert.equal(completed, 1);
});

test('failed prompt generation stays clean and a completed result marks meaningful work', async () => {
  for (const succeeds of [false, true]) {
    const store = project();
    let state = { view: 'drop' };
    const submit = callback('../src/App.tsx', 'handlePromptSubmit', {
      useProjectStore: store, conceptEpochRef: { current: 0 }, FormData, Blob, File, URL, atob, crypto,
      companionWorkspace: { assertReviewed() {}, beginSubmission() {}, confirmSubmission() {} },
      localStorage: { getItem: () => null, setItem() {} }, API: 'http://test',
      setState: update => { state = update(state); },
      fetch: async () => ({ ok: succeeds, statusText: 'Failed', json: async () => succeeds ? { image_b64: 'cGljdHVyZQ==' } : { error: 'Generation refused' } }),
    });
    await submit('A chair');
    assert.equal(store.getState().isDirty, succeeds);
    assert.equal(store.getState().conceptIterations.length, succeeds ? 1 : 0);
    assert.equal(state.view, succeeds ? 'segment' : 'drop');
  }
});

test('Continue with the existing photo set resumes its edited review without replacement or a prompt', async () => {
  const store = project();
  const files = [new File(['one'], 'one.png'), new File(['two'], 'two.png')];
  store.getState().setMultiFiles(files);
  await store.getState().setPhotoSelection(files[0], new File(['selected'], 'subject.png'), true);
  const selections = store.getState().photoReviews;
  let view;
  const proceed = callback('../src/App.tsx', 'handleMultipleImages', {
    useProjectStore: store, setState: update => { view = update({ view: 'drop' }).view; },
    useMediaLibraryStore: { getState: () => ({ importFiles: () => assert.fail('already retained') }) },
  });
  assert.equal(await proceed([...files]), true);
  assert.equal(view, 'multi');
  assert.equal(store.getState().isCloseGuardOpen, false);
  assert.equal(store.getState().photoReviews, selections);
  assert.equal(store.getState().isDirty, true);
});
