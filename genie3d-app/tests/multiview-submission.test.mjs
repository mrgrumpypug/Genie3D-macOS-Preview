import { companionWorkspace } from '../src/features/phone/workspaceDesktop.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { webcrypto } from 'node:crypto';

// Execute the actual callbacks with controlled React state and deferred HTTP.
function callback(path, name, context) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let declaration;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) declaration = node;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(declaration, name);
  const code = ts.transpileModule(`globalThis.handler = ${declaration.initializer.getText(ast)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const sandbox = { useCallback: fn => fn, companionWorkspace, cookieCutterSelected: false, photogrammetrySelected: false, legacyGeneration: false, needsToolChoice: false, MAX_IMAGES: 20, onOpenCookieCutter: undefined, ...context };
  const session = { id: 'fixture', runtime: {}, status: 'idle' };
  sandbox.projectSessions = { capture: () => ({ ...context, session, project: context.useProjectStore }),
    acquire: async () => {}, finish() {}, submit: (_id, ...args) => context.fetch(...args) };
  sandbox.structuredClone = structuredClone;
  sandbox.QueuedGenerationCancelled = class extends Error {};
  vm.runInNewContext(code, sandbox);
  return sandbox.handler;
}

test('restored binary JPEGs survive omnibox to photo review with their bytes intact', async () => {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/components/multiImageFiles.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports, File, crypto: webcrypto });
  const photos = [new File(['photo A'], 'IMG_0654.JPG', { type: 'application/octet-stream', lastModified: 123 }),
    new File(['photo B'], 'IMG_0655.jpeg', { type: 'application/octet-stream', lastModified: 456 })];
  let state = { view: 'drop', multiFiles: photos };
  let stored;
  const handler = callback('../src/App.tsx', 'handleMultipleImages', {
    useProjectStore: { getState: () => ({ requestAction: async (_, action) => { await action(); return true; }, clearProjectSession() {}, setProjectName() {}, setMultiFiles(files) { stored = files; } }) },
    useMediaLibraryStore: { getState: () => ({ importFiles: async () => {} }) },
    setState: update => { state = update(state); },
  });
  await handler(photos, 'da3-base');
  assert.equal(state.view, 'multi');
  assert.equal(stored, photos);
  await handler(photos, 'hunyuan3d-2.1');
  assert.equal(state.selectedModelId, 'genie-fusion', 'single-image model must not leak into photo intake');
  const [intake] = callback('../src/components/MultiImageInput.tsx', '[initialIntake]', {
    initialFiles: state.multiFiles, appendMultiImageFiles: exports.appendMultiImageFiles,
    useState: init => [init()],
  });
  assert.equal(intake.error, '');
  assert.equal(intake.files.length, 2);
  for (let i = 0; i < 2; i++) {
    assert.equal(intake.files[i].type, 'image/jpeg');
    assert.equal(intake.files[i].lastModified, photos[i].lastModified);
    assert.equal(await intake.files[i].text(), await photos[i].text());
  }
  const rejected = exports.appendMultiImageFiles([], [new File(['bad'], 'notes.txt', { type: 'text/plain' })]);
  assert.equal(rejected.files.length, 0);
  assert.match(rejected.error, /Only PNG/);
});

test('drop staging preserves whole pictures and repeated delivery adds no duplicates', async () => {
  const exports = {};
  const source = readFileSync(new URL('../src/components/multiImageFiles.ts', import.meta.url), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports, crypto: webcrypto });
  let files = [];
  let libraryWrites = 0;
  const stage = callback('../src/components/DropZone.tsx', 'stageImages', {
    isGeneratingConcept: false,
    batchSelected: false,
    onOpenBatch: undefined,
    useMediaLibraryStore: { getState: () => ({ importFiles: async () => { libraryWrites++; } }) },
    appendMultiImageFiles: exports.appendMultiImageFiles,
    identifyImageFiles: exports.identifyImageFiles,
    setPendingIntake() {}, setIntakeError(message) { assert.equal(message, ""); },
    setStagedFiles: update => { files = update(files); },
  });
  const first = new File(['picture with disconnected subject parts'], 'front.png', { type: 'image/png', lastModified: 10 });
  const second = new File(['second view'], 'left.png', { type: 'image/png', lastModified: 20 });
  await stage([first]);
  assert.equal(files.length, 1);
  assert.equal(files[0], first);
  await Promise.all([
    stage([first, second]),
    stage([new File([first], 'image.png', { type: first.type, lastModified: 999 })]),
    stage([new File([second], 'clipboard.png', { type: second.type, lastModified: 1000 })]),
  ]);
  assert.equal(files.length, 2);
  assert.deepEqual(
    new Uint8Array(await files[1].arrayBuffer()),
    new Uint8Array(await second.arrayBuffer()),
  );
  files = []; // Removing the temporary intake must leave no library entry.
  assert.equal(libraryWrites, 0);
});

test('deliberate single and multi Continue callbacks retain the chosen images', async () => {
  const photo = new File(['photo'], 'photo.png', {type: 'image/png'});
  const writes = [];
  const context = {
    useProjectStore: {getState: () => ({requestAction: async (_, action) => { await action(); return true; }, clearProjectSession() {}, setProjectName() {}, setSourceAsset() {}, recordConceptIteration() {}, setMultiFiles() {}})},
    useMediaLibraryStore: {getState: () => ({importFiles: async files => { writes.push(files); }})},
    setState() {},
  };
  await callback('../src/App.tsx', 'handleImageDropped', context)(photo, 'blob:test');
  assert.deepEqual([...writes[0]], [photo]);
  const multiple = [photo, new File(['other'], 'other.png', {type: 'image/png'})];
  await callback('../src/App.tsx', 'handleMultipleImages', context)(multiple);
  assert.equal(writes[1], multiple);
});

function reconstruction(modelId = 'hunyuan3d-2.1', legacyGeneration = false, fusion25 = true, materialSettings = {}) {
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const original = [new File(['original'], 'angle-a.png'), new File(['original2'], 'angle-b.png')];
  let state = { view: 'multi', multiFiles: original, jobId: 'stale' };
  let progress = 75;
  const requests = [];
  const context = {
    useDevStore: { getState: () => ({ legacyGeneration }) },
    isGeneratingRef: { current: false }, meshEpochRef: { current: 0 },
    meshRequestRef: { current: null }, activeMeshJobRef: { current: 'stale' },
    API: 'http://test', FormData, URL: { createObjectURL: () => 'blob:cutout', revokeObjectURL() {} },
    setState: update => { state = update(state); },
    setGenerationProgress: value => { progress = value; },
    useProjectStore: { getState: () => ({ setSourceAsset() {}, setMultiFiles() {} }) },
    fetch: (url, options) => { requests.push({ url, options }); return url.endsWith('/cancel') ? Promise.resolve({}) : pending; },
  };
  const submit = callback('../src/App.tsx', 'handleReconstruct', context);
  const selection = { sources: original, files: original.map(file => new File(['cutout'], `${file.name}-subject.png`)), kind: 'photos', views: [], settings: { model_id: modelId, steps: 35, guidance: 6.5, octree_res: 320, generate_texture: false, cadfit: true, fusion25, mesh_upscale: true, mesh_upscale_level: 2, image_settings: [{ steps: 25, guidance: 5 }, { steps: 60, guidance: 7 }] } };
  Object.assign(selection.settings, materialSettings);
  return { submit: () => submit(selection), resolve, context, requests, original, state: () => state, progress: () => progress };
}

test('Fusion semantic materials reach multipart/provenance and enable texture display with photo textures off', async () => {
  const run = reconstruction('genie-fusion', false, true, { semantic_materials: true, advanced_pbr: false });
  const pending = run.submit();
  await new Promise(setImmediate);
  assert.equal(run.requests[0].options.body.get('semantic_materials'), 'true');
  assert.equal(run.requests[0].options.body.get('generate_texture'), 'false');
  assert.equal(run.context.meshRequestRef.current.generation.semantic_materials, true);
  assert.equal(run.state().generateTexture, true);
  run.resolve({ ok: true, json: async () => ({ job_id: 'materials-job' }) });
  await pending;
  assert.equal(run.state().generateTexture, true);
});

test('normal photo requests force Fusion2.5 for reopened legacy settings; developer opt-out remains explicit', async () => {
  for (const legacy of [false, true]) {
    const run = reconstruction('da3-base', legacy, false);
    const pending = run.submit();
    await new Promise(setImmediate);
    assert.equal(run.requests[0].options.body.get('fusion25'), String(!legacy));
    assert.equal(run.requests[0].options.body.getAll('fusion25').length, 1);
    assert.equal(run.context.meshRequestRef.current.generation.fusion25, !legacy);
    run.resolve({ ok: true, json: async () => ({ job_id: 'new', reconstruction_id: 'new' }) });
    await pending;
  }
});

test('unordered reconstruction enters the shared loading viewport before upload returns, then attaches progress job', async () => {
  const run = reconstruction();
  const pending = run.submit();
  assert.equal(run.state().view, 'generating');
  assert.equal(run.state().cutoutUrl, 'blob:cutout');
  assert.equal(run.state().jobId, undefined);
  assert.equal(run.progress(), 0);
  assert.equal(run.context.activeMeshJobRef.current, null);
  await run.submit();
  assert.equal(run.requests.length, 1, 'double click must not submit another job');
  assert.equal(run.requests[0].options.body.getAll('images').length, 2);
  assert.equal(run.requests[0].options.body.getAll('source_images').length, 2);
  assert.equal(run.requests[0].options.body.getAll('source_images')[0], run.original[0]);
  assert.equal(run.requests[0].options.body.get('views'), '[]');
  assert.deepEqual(run.requests[0].options.body.getAll('model_id'), ['genie-fusion']);
  assert.equal(run.requests[0].options.body.get('octree_res'), '320');
  assert.equal(run.requests[0].options.body.get('steps'), '35');
  assert.deepEqual(JSON.parse(run.requests[0].options.body.get('image_settings')), [{ steps: 25, guidance: 5 }, { steps: 60, guidance: 7 }]);
  assert.equal(run.requests[0].options.body.get('cadfit'), 'true');
  assert.equal(run.requests[0].options.body.get('fusion25'), 'true');
  assert.equal(run.requests[0].options.body.get('mesh_upscale_level'), '2');
  run.resolve({ ok: true, json: async () => ({ job_id: 'mv-job' }) });
  await pending;
  assert.equal(run.state().jobId, 'mv-job');
  assert.equal(run.context.activeMeshJobRef.current, 'mv-job');
  assert.equal(run.state().isSubmittingMulti, false);
  assert.equal(run.context.meshRequestRef.current.generation.fusion25, true);
});

for (const [name, response, message] of [
  ['server rejection', { ok: false, json: async () => ({ detail: 'Insufficient memory' }) }, /Insufficient memory/],
  ['missing job', { ok: true, json: async () => ({}) }, /no generation job/],
]) {
  test(`unordered reconstruction ${name} restores review with a visible error and original inputs`, async () => {
    const run = reconstruction();
    const pending = run.submit();
    run.resolve(response);
    await pending;
    assert.equal(run.state().view, 'multi');
    assert.equal(run.state().multiFiles, run.original);
    assert.match(run.state().error, message);
    assert.equal(run.state().isSubmittingMulti, false);
    assert.equal(run.context.isGeneratingRef.current, false);
  });
}

test('leaving while unordered reconstruction upload is pending cancels the late job without reopening generation', async () => {
  const run = reconstruction();
  const pending = run.submit();
  run.context.meshEpochRef.current++;
  run.context.setState(() => ({ view: 'drop' }));
  run.resolve({ ok: true, json: async () => ({ job_id: 'late-job' }) });
  await pending;
  assert.equal(run.state().view, 'drop');
  assert.equal(run.requests[1].url, 'http://test/jobs/late-job/cancel');
});

test('mouse Paste consumes one image representation per clipboard item', async () => {
  let files;
  let closed = false;
  const paste = callback('../src/components/DropZone.tsx', 'pasteFromMouse', {
    File, navigator: { clipboard: { read: async () => [{ types: ['image/png', 'text/html'],
      getType: async () => new Blob(['picture'], { type: 'image/png' }) }] } },
    setPasteMenu: value => { closed = value === null; },
    stageImages: async value => { files = value; },
    setIntakeError: message => assert.fail(message),
  });
  await paste();
  assert.equal(closed, true);
  assert.equal(files.length, 1);
  assert.equal(files[0].type, 'image/png');
});

test('desktop mouse Paste uses native image bytes without browser permission reads', async () => {
  let files;
  const paste = callback('../src/components/DropZone.tsx', 'pasteFromMouse', {
    File, Uint8Array, atob,
    isTauri: () => true,
    invoke: async command => {
      assert.equal(command, 'read_native_clipboard');
      return { image: btoa('native pixels'), text: null };
    },
    navigator: { clipboard: { read: () => assert.fail('browser clipboard read') } },
    setPasteMenu() {}, stageImages: async value => { files = value; },
    setIntakeError: message => assert.fail(message),
  });
  await paste();
  assert.equal(files[0].type, 'image/png');
  assert.equal(await files[0].text(), 'native pixels');
});

test('desktop mouse Paste replaces selected text and never falls back on native failure', async () => {
  let text = 'hello world';
  let failure;
  let reject = false;
  const paste = callback('../src/components/DropZone.tsx', 'pasteFromMouse', {
    isTauri: () => true,
    invoke: async () => { if (reject) throw new Error('clipboard busy'); return { text: 'Genie', image: null }; },
    navigator: { clipboard: { read: () => assert.fail('browser clipboard read') } },
    textareaRef: { current: { selectionStart: 6, selectionEnd: 11, focus() {} } },
    requestAnimationFrame: fn => fn(),
    setPrompt: fn => { text = fn(text); }, setPasteMenu() {},
    setIntakeError: message => { failure = message; },
  });
  await paste();
  assert.equal(text, 'hello Genie');
  reject = true;
  await paste();
  assert.match(failure, /clipboard busy/);
});

test('omnibox context menu copy and cut are content sensitive', async () => {
  let copiedText = '';
  let updatedPrompt = '';
  let closed = false;

  const textareaMock = {
    value: 'castle on island',
    selectionStart: 0,
    selectionEnd: 6,
    focus() {},
    setSelectionRange() {},
  };

  const copy = callback('../src/components/DropZone.tsx', 'handleCopy', {
    prompt: 'castle on island',
    textareaRef: { current: textareaMock },
    setPasteMenu: val => { closed = val === null; },
    navigator: {
      clipboard: {
        writeText: async text => { copiedText = text; },
      },
    },
  });

  await copy();
  assert.equal(closed, true);
  assert.equal(copiedText, 'castle');

  const cut = callback('../src/components/DropZone.tsx', 'handleCut', {
    prompt: 'castle on island',
    textareaRef: { current: textareaMock },
    setPasteMenu: () => {},
    setPrompt: val => { updatedPrompt = val; },
    navigator: {
      clipboard: {
        writeText: async text => { copiedText = text; },
      },
    },
  });

  await cut();
  assert.equal(copiedText, 'castle');
  assert.equal(updatedPrompt, ' on island');
});

test('omnibox context menu copy and cut recognize staged pictures', async () => {
  let copiedName = '';
  let updatedFiles = [];
  const sampleFile = new File(['pic'], 'sample.png', { type: 'image/png' });

  const copy = callback('../src/components/DropZone.tsx', 'handleCopy', {
    stagedFiles: [sampleFile],
    selectedImageIndices: [0],
    setPasteMenu: () => {},
    fileToPngBlob: async f => f,
    navigator: {
      clipboard: {
        writeText: async text => { copiedName = text; },
      },
    },
  });

  await copy();
  assert.equal(copiedName, 'sample.png');

  const cut = callback('../src/components/DropZone.tsx', 'handleCut', {
    stagedFiles: [sampleFile],
    selectedImageIndices: [0],
    setPasteMenu: () => {},
    handleCopy: copy,
    setStagedFiles: update => { updatedFiles = update([sampleFile]); },
    setStagedPreviews: () => {},
    setSelectedImageIndices: () => {},
    fileToPngBlob: async f => f,
    navigator: {
      clipboard: {
        writeText: async text => { copiedName = text; },
      },
    },
  });

  await cut();
  assert.equal(copiedName, 'sample.png');
  assert.equal(updatedFiles.length, 0);
});



test('stage Back opens photo preparation retaining the original files', async () => {
  let state = { view: 'viewport', multiFiles: [new File(['a'], 'a.png'), new File(['b'], 'b.png')] };
  const files = state.multiFiles;
  const navigate = callback('../src/App.tsx', 'navigateStage', {
    stageContext: { blocked: '' }, isGeneratingRef: { current: false },
    activeSession: { id: 'fixture' }, useProjectSessions: { getState: () => ({ activeId: 'fixture' }) },
    activeBatchGroup: null,
    useProjectStore: { getState: () => ({ conceptIterations: [], meshVersions: [], multiFiles: files, closeHub() {} }) },
    state, setState: update => { state = update(state); }, runProjectNavigation: async action => { await action(); return true; },
    batchGroupId: null, batchDraftRef: { current: null }, batchReviewOpen: false, batchOpen: false,
    setCookieCutterOpen() {}, sideView: false, currentStage: 'model', conceptEpochRef: { current: 0 },
    fetch: async () => ({}), API: 'http://fixture',
  });
  await navigate('photos');
  assert.equal(state.view, 'multi');
  assert.equal(state.multiFiles, files);
  assert.equal(state.imageFile, undefined);
});

test('explicit photogrammetry Continue preserves staged files and calls onMultipleImages', async () => {
  const staged = [new File(['a'], 'a.png', { type: 'image/png' }), new File(['b'], 'b.png', { type: 'image/png' })];
  let passedFiles = [];
  let passedModel = '';
  const continueImages = callback('../src/components/DropZone.tsx', 'handleContinueImages', {
    photogrammetrySelected: true,
    batchSelected: false, onOpenBatch: undefined,
    setStagedFiles: undefined,
    pendingIntake: 0,
    continuePendingRef: { current: false }, setPendingIntake() {}, setIntakeError: message => assert.fail(message),
    imageIntakeRoute: count => count >= 2 ? 'multiview' : 'single',
    stagedFiles: staged,
    handleProcessFile: () => {},
    onMultipleImages: (files, modelId) => {
      passedFiles = files;
      passedModel = modelId;
    },
    multiViewModelId: 'vggt-omega',
  });

  await continueImages();
  assert.equal(passedFiles.length, 2);
  assert.equal(passedFiles[0].name, 'a.png');
  assert.equal(passedFiles[1].name, 'b.png');
  assert.equal(passedModel, 'da3-base');
});

test('unassigned images open the tool chooser without retaining or submitting anything', async () => {
  const stagedFiles = [new File(['a'], 'a.png'), new File(['b'], 'b.png')];
  let menu, focused = false;
  const handler = callback('../src/components/DropZone.tsx', 'handleContinueImages', {
    needsToolChoice: true, pendingIntake: 0, stagedFiles,
    continuePendingRef: { current: false }, multiViewModelId: 'da3-base', batchSelected: false,
    onOpenBatch: undefined, setStagedFiles() { assert.fail('must retain unassigned files'); },
    setPendingIntake() { assert.fail('must not start submission'); },
    handleProcessFile() { assert.fail('must not choose single route'); },
    onMultipleImages() { assert.fail('must not choose photo route'); },
    setActiveActionMenu: value => { menu = value; }, requestAnimationFrame: run => run(),
    addMenuRef: { current: { querySelector: () => ({ focus() { focused = true; } }) } },
  });
  await handler();
  assert.equal(menu, 'plug'); assert.equal(focused, true); assert.equal(stagedFiles.length, 2);
});

for (const count of [1, 21]) test(`selected photogrammetry refuses ${count} photos before fallback or submission`, async () => {
  let error;
  const handler = callback('../src/components/DropZone.tsx', 'handleContinueImages', {
    photogrammetrySelected: true, pendingIntake: 0, stagedFiles: Array.from({ length: count }, (_, i) => new File(['photo'], `photo-${i}.png`)),
    continuePendingRef: { current: false }, multiViewModelId: 'da3-base', batchSelected: false,
    onOpenBatch: undefined, setStagedFiles() {},
    handleProcessFile() { assert.fail('must not use single-image generation'); },
    onMultipleImages() { assert.fail('must not submit invalid photo set'); },
    setPendingIntake() { assert.fail('must not begin submission'); },
    setIntakeError: value => { error = value; },
  });
  await handler(); assert.match(error, /2–20 photos/);
});
