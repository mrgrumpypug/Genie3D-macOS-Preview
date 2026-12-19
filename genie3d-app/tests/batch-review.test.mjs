import { companionWorkspace } from '../src/features/phone/workspaceDesktop.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { webcrypto } from 'node:crypto';

const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const api = {};
vm.runInNewContext(compile('../src/features/batch/batchApi.ts'), { exports: api });
const model = {};
vm.runInNewContext(compile('../src/features/batch/batchReviewModel.ts'), { exports: model, crypto: webcrypto, require: () => api });
function callback(path, name, context) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let declaration;
  function visit(node) { if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) declaration = node; ts.forEachChild(node, visit); }
  visit(ast); assert.ok(declaration, name);
  const code = ts.transpileModule(`globalThis.handler = ${declaration.initializer.getText(ast)}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const sandbox = { useCallback: fn => fn, companionWorkspace, cookieCutterSelected: false, photogrammetrySelected: false, legacyGeneration: false, needsToolChoice: false, MAX_IMAGES: 20, onOpenCookieCutter: undefined, ...context };
  vm.runInNewContext(code, sandbox); sandbox[name] = sandbox.handler; return sandbox.handler;
}
const file = name => new File(['test'], name, { type: 'image/png', lastModified: 3 });

test('thousands of review images keep original File references and no decoded bytes', () => {
  const files = Array.from({ length: 5000 }, (_, i) => file(`${i}.png`));
  const draft = model.createBatchReview(files);
  assert.equal(draft.images.length, 5000);
  assert.equal(draft.images[4980].file, files[4980]);
  assert.equal(new Set(draft.images.map(item => item.id)).size, 5000);
  assert.equal(draft.mode, 'tandem'); assert.equal(draft.groupId, null);
  draft.images[3].included = false;
  assert.equal(model.batchReviewCount(draft), 4999);
  assert.equal(draft.images.slice(48, 96).length, model.REVIEW_PAGE_SIZE);
  assert.equal(model.validateBatchReview(draft), '');
  assert.equal(model.stageBatchImages([], files).files.length, 5000, 'batch intake must not inherit the 20-view limit');
  const nested = [file('photo.png'), file('photo.png')];
  Object.defineProperty(nested[0], 'webkitRelativePath', { value: 'a/photo.png' });
  Object.defineProperty(nested[1], 'webkitRelativePath', { value: 'b/photo.png' });
  assert.equal(model.stageBatchImages([], nested).files.length, 2);
  assert.equal(model.stageBatchImages(nested, nested).files.length, 2);
});

test('prompt repetitions remain separate definitions and edited counts validate before submission', () => {
  const draft = model.createBatchReview('3 | A brass compass\nA robot');
  assert.equal(model.batchReviewCount(draft), 4);
  assert.equal(draft.prompts[0].prompt, 'A brass compass');
  draft.prompts[1].count = 5;
  assert.equal(model.batchReviewCount(draft), 8);
  draft.prompts[0].count = 1.5; assert.match(model.validateBatchReview(draft), /variations/);
  draft.prompts[0].count = 1; draft.prompts[1].prompt = ' '; assert.match(model.validateBatchReview(draft), /text/);
  const next = model.createBatchReview([file('source.png')]);
  next.settings.steps = 10; assert.equal(draft.settings.steps, 40, 'settings snapshots must not share objects');
});

test('Add to queue preserves exact prompt/settings snapshots and leaves the composer/current queue intact', async () => {
  const origin={id:'origin',batch:{reviewDraft:{...model.createBatchReview('Old prompt'),name:'My batch',mode:'parallel',workers:3,settings:{...model.DEFAULT_BATCH_SETTINGS,steps:20}},reviewOpen:false}};
  const other={id:'other',batch:{reviewDraft:null,reviewOpen:false}};
  const sessions=new Map([[origin.id,origin],[other.id,other]]);let active=origin;
  const requests=[],queued=[],navigation=[];
  const proceed=callback('../src/App.tsx','openCustomBatchPrompts',{
    crypto:webcrypto,createBatchReview:model.createBatchReview,validateBatchReview:model.validateBatchReview,
    projectSessions:{active:()=>active,setBatchField(key,value,id){sessions.get(id).batch[key]=value;}},
    useProjectLibraryStore:{getState:()=>({refresh:async()=>{}})},setNavigationOpen:value=>navigation.push(value),
    enqueuePromptBatch:(group,draft)=>queued.push({group,draft}),
    batchRequest:async(path,init)=>{requests.push({path,body:init?.body&&JSON.parse(init.body)});if(requests.length===1)active=other;return{id:'saved',status:'DRAFT'};},
  });
  await proceed([' ']);assert.equal(requests.length,0);
  const prompts=['A robot','3 | literal prompt\nwith a second line','','A robot'];await proceed(prompts);
  assert.deepEqual(requests.map(request=>request.path),[''],'registration does not dispatch or cancel generation');
  const body=requests[0].body;
  assert.deepEqual(body.prompts,[{prompt:'A robot',count:1},{prompt:'3 | literal prompt\nwith a second line',count:1},{prompt:'A robot',count:1}]);
  assert.equal(body.name,'My batch');assert.equal(body.settings.steps,20);assert.equal(body.mode,'parallel');assert.equal(body.workers,3);assert.equal(body.stop_after_concepts,true);
  assert.equal(queued.length,1);assert.equal(queued[0].group.id,'saved');assert.equal(queued[0].draft.groupId,'saved');
  assert.equal(origin.batch.reviewDraft.groupId,null);assert.equal(origin.batch.reviewOpen,false);assert.equal(other.batch.reviewDraft,null);assert.equal(other.batch.reviewOpen,false);assert.deepEqual(navigation,[],'late response does not change visible navigation');
  active=origin;await proceed(prompts);assert.equal(queued.length,2);assert.deepEqual(navigation,[true]);
  assert.equal(requests[1].body.name,'A robot','the next addition derives its own collection name');
});

test('Batch omnibox prompt opens the choice without entering review or generation', async () => {
  const routes = [];
  let menu = null;
  const context = { prompt: 'A robot', isGeneratingConcept: false, batchSelected: true, photogrammetrySelected: false,
    setActiveActionMenu: value => { menu = value; }, onPromptSubmit: () => routes.push(['single']),
    selectedModelId: 'flux2-klein-4b', viewMode: 'auto', enable3DOptimizer: true };
  await callback('../src/components/DropZone.tsx', 'handleSubmitPrompt', context)();
  assert.equal(menu, 'batch-prompt');
  assert.deepEqual(routes, []);
  for (const overrides of [{ prompt: ' ' }, { isGeneratingConcept: true }]) {
    menu = null;
    await callback('../src/components/DropZone.tsx', 'handleSubmitPrompt', { ...context, ...overrides })();
    assert.equal(menu, null);
  }
  await callback('../src/components/DropZone.tsx', 'handleSubmitPrompt', { ...context, batchSelected: false })();
  assert.deepEqual(routes, [['single']]);
});

test('Batch paste/picker intake stages until explicit Proceed and bypasses single-object naming', async () => {
  const files = [file('pasted.png')]; let staged = [], opened = 0;
  await callback('../src/components/DropZone.tsx', 'stageImages', {
    isGeneratingConcept: false, batchSelected: true, onOpenBatch: () => { opened++; },
    stageBatchImages: model.stageBatchImages,
    setIntakeError() {}, setStagedFiles: update => { staged = update(staged); },
    setPendingIntake() { assert.fail('must not stage camera views'); },
  })(files);
  assert.equal(staged[0], files[0]); assert.equal(opened, 0);
  await callback('../src/components/DropZone.tsx', 'handleContinueImages', {
    pendingIntake: 0, batchSelected: true, stagedFiles: staged,
    continuePendingRef: { current: false }, setPendingIntake() {}, setIntakeError: message => assert.fail(message),
    useMediaLibraryStore: { getState: () => ({ importFiles: async files => { assert.equal(files, staged); } }) },
    handleProcessFile: undefined, onMultipleImages: undefined, multiViewModelId: 'unused',
    setStagedFiles: undefined,
    onOpenBatch: value => { assert.equal(value, staged); opened++; },
  })();
  assert.equal(opened, 1);
  const source = readFileSync(new URL('../src/components/DropZone.tsx', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('DropZone.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let naming;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect' && node.arguments[0]?.getText(ast).includes('store.projectFilePath')) naming = node.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(ast); assert.ok(naming);
  const sandbox = { batchSelected: true, useProjectStore: { getState() { assert.fail('batch must not inspect or rename the editor project'); } } };
  vm.runInNewContext(`(${naming.getText(ast)})()`, sandbox);
});

function submission(draft, extras = {}) {
  const calls = [], notices = [], importing = { current: false }; let current = draft, refresh = 0;
  const start = callback('../src/features/batch/BatchReviewWorkspace.tsx', 'start', {
    draft, importing, validateBatchReview: model.validateBatchReview, controllerRef: { current: null }, AbortController,
    projectSessions: { active: () => undefined },
    setBusy() {}, setError: value => { if (value) calls.push(['error', value]); }, setCopyStatus() {}, setGroup() {}, setRevision() {},
    change: update => { current = update(current); }, refreshProjects: async () => { refresh++; }, onNotify: value => notices.push(value),
    batchRequest: async (path, init) => {
      calls.push([path, init?.body ? JSON.parse(init.body) : init?.method]);
      if (!path) return { id: 'batch-id', total: 0, status: 'DRAFT' };
      if (path.includes('?')) return { total: 2 };
      return {};
    },
    uploadBatchImages: async (id, files, progress) => { calls.push(['files', files.map(file => file.name)]); for (let i = 0; i < files.length; i++) progress(i + 1); return { accepted: files.length, rejected: [] }; },
    ...extras,
  });
  return { start, calls, notices, importing, current: () => current, refreshed: () => refresh };
}

test('created batch links to its captured originating session after navigation', async () => {
  let owner = 'origin'; const links = [];
  const run = submission(model.createBatchReview('A small robot'), {
    projectSessions: { active: () => ({ id: owner }), setWorkspace: (id, update) => links.push([id, update({ view: 'drop' })]) },
    batchRequest: async path => {
      if (!path) { owner = 'other'; return { id: 'batch-id', total: 1 }; }
      return { total: 1 };
    },
  });
  await run.start();
  assert.equal(links.length, 1); assert.equal(links[0][0], 'origin');
  assert.equal(links[0][1].batchGroupId, 'batch-id');
});

test('Start snapshots shared settings and only included files, then starts after copying', async () => {
  const draft = model.createBatchReview([file('a.png'), file('excluded.png'), file('b.png')]);
  draft.images[1].included = false; draft.settings.cadfit = true; draft.settings.steps = 10;
  draft.images.forEach(item => { item.preparedFile = item.file; });
  const run = submission(draft);
  assert.equal(run.calls.length, 0, 'draft review must not perform IO');
  await run.start();
  assert.deepEqual(run.calls.find(row => row[0] === 'files')[1], ['a.png', 'b.png']);
  assert.equal(run.calls[0][1].settings.steps, 10); assert.equal(run.calls[0][1].settings.cadfit, true);
  assert.equal(run.calls.at(-1)[0], '/batch-id/start');
  assert.equal(run.current().copyCursor, 2); assert.equal(run.current().groupId, 'batch-id');
  assert.equal(run.refreshed(), 1);
});

test('prompt start serializes per-prompt counts without uploading files', async () => {
  const draft = model.createBatchReview('2 | Compass\n4 | Robot');
  const run = submission(draft); await run.start();
  assert.deepEqual(run.calls[0][1].prompts, [{ prompt: 'Compass', count: 2 }, { prompt: 'Robot', count: 4 }]);
  assert.equal(run.calls.some(row => row[0] === 'files'), false);
});

test('Start cannot create a group until included subjects have been prepared', async () => {
  const run = submission(model.createBatchReview([file('unprepared.png')]));
  await run.start();
  assert.equal(run.calls.length, 1);
  assert.match(run.calls[0][1], /subject selection/);
  assert.equal(run.current().groupId, null);
});

const preparationModule = {};
vm.runInNewContext(compile('../src/features/batch/batchSubjectPreparation.ts'), {
  exports: preparationModule, AbortController, require: () => ({}),
});
const settle = async () => { for (let i = 0; i < 35; i++) await Promise.resolve(); };
test('subject preparation is serial, saves before publishing, continues failures and retries', async () => {
  let images = model.createBatchReview([file('a.png'), file('bad.png'), file('c.png')]).images;
  const requests = [], writes = []; let fail = true;
  const queue = new preparationModule.BatchSubjectPreparation('draft', (id, patch) => {
    images = images.map(item => item.id === id ? { ...item, ...patch } : item);
    queue.sync(images, true);
  }, source => new Promise((resolve, reject) => requests.push({ source, resolve, reject })), async (id, selected) => {
    writes.push(id); if (fail && selected.name === 'bad.png') throw new Error('Invalid subject');
    return new File([selected], `disk-${selected.name}`);
  });
  queue.sync(images, true); assert.equal(requests.length, 1);
  requests[0].resolve(requests[0].source); await settle();
  assert.equal(images[0].selectionStatus, 'ready'); assert.equal(images[0].preparedFile.name, 'disk-a.png');
  assert.equal(requests.length, 2);
  requests[1].resolve(requests[1].source); await settle();
  assert.match(images[1].selectionError, /Invalid subject/); assert.equal(requests.length, 3);
  requests[2].resolve(requests[2].source); await settle();
  assert.equal(images[2].selectionStatus, 'ready');
  fail = false; queue.retry(images[1].id); assert.equal(requests.length, 4);
  requests[3].resolve(requests[3].source); await settle();
  assert.ok(images.every(item => item.preparedFile)); assert.equal(writes.length, 4);
  queue.retry(images[0].id);
  assert.equal(images[0].preparedFile, undefined, 'Auto Select must clear a completed cutout before preparing again');
  assert.equal(requests.length, 5);
  requests[4].resolve(requests[4].source); await settle();
  assert.equal(images[0].selectionStatus, 'ready');
  await queue.dispose();
});

test('Back pauses new preparation starts and reopening continues; dispose suppresses late result', async () => {
  let images = model.createBatchReview([file('a.png'), file('b.png')]).images;
  const requests = [];
  const queue = new preparationModule.BatchSubjectPreparation('draft', (id, patch) => {
    images = images.map(item => item.id === id ? { ...item, ...patch } : item);
  }, (source, signal) => new Promise(resolve => requests.push({ source, signal, resolve })), async (_id, selected) => selected);
  queue.sync(images, true); queue.sync(images, false);
  requests[0].resolve(requests[0].source); await settle();
  assert.equal(requests.length, 1); assert.ok(images[0].preparedFile);
  queue.sync(images, true); assert.equal(requests.length, 2);
  const disposed = queue.dispose(); assert.equal(requests[1].signal.aborted, true);
  requests[1].resolve(requests[1].source); await disposed;
  assert.equal(images[1].preparedFile, undefined);
});

test('resource refusal pauses new subject requests until failed image is excluded', async () => {
  let images = model.createBatchReview([file('a.png'), file('b.png')]).images;
  const requests = [];
  const queue = new preparationModule.BatchSubjectPreparation('draft', (id, patch) => {
    images = images.map(item => item.id === id ? { ...item, ...patch } : item);
    queue.sync(images, true);
  }, source => new Promise((resolve, reject) => requests.push({ source, resolve, reject })), async (_id, selected) => selected);
  queue.sync(images, true);
  requests[0].reject(new Error('Subject selection failed (409).')); await settle();
  assert.equal(requests.length, 1); assert.match(images[0].selectionError, /Preparation paused/);
  images[0].included = false; queue.sync(images, true);
  assert.equal(requests.length, 2);
  requests[1].resolve(requests[1].source); await settle(); await queue.dispose();
});

test('prepared upload sends both original and selected subject without changing original reference', async () => {
  const bodies = [], uploadApi = {};
  vm.runInNewContext(compile('../src/features/batch/batchApi.ts'), {
    exports: uploadApi, FormData,
    fetch: async (_url, init) => { bodies.push(init.body); return { ok: true, json: async () => ({ id: 'item' }) }; },
  });
  const original = file('original.png'), cutout = file('cutout.png');
  await uploadApi.uploadBatchImages('id', [original], () => {}, new AbortController().signal, new Map([[original, cutout]]));
  assert.equal(await bodies[0].get('image').text(), await original.text());
  assert.equal(bodies[0].get('prepared').name, 'subject.png');
});

test('double start is reserved synchronously and an upload failure retains the saved group/cursor', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const draft = model.createBatchReview([file('a.png'), file('b.png')]);
  draft.images.forEach(item => { item.preparedFile = item.file; });
  const run = submission(draft, { uploadBatchImages: async (_id, _files, progress) => { progress(1); await gate; throw new Error('Connection interrupted'); } });
  const first = run.start(); await Promise.resolve(); await run.start();
  assert.equal(run.calls.filter(row => row[0] === '').length, 1);
  release(); await first;
  assert.equal(run.current().groupId, 'batch-id'); assert.equal(run.current().copyCursor, 1);
  assert.equal(run.calls.some(row => row[0] === '/batch-id/start'), false);
  assert.match(run.calls.at(-1)[1], /Connection interrupted/);
});

test('queue controls use the existing cancel/resume/retry APIs and refresh errors visibly', async () => {
  for (const command of ['cancel', 'resume', 'retry']) {
    const calls = []; let refreshed = 0;
    const action = callback('../src/features/batch/BatchReviewWorkspace.tsx', 'action', {
      draft: { groupId: 'stable-id' }, importing: { current: false }, setBusy() {}, setError() {}, setRevision() { refreshed++; },
      batchRequest: async (...args) => calls.push(args),
    });
    await action(command); assert.equal(calls[0][0], `/stable-id/${command}`); assert.equal(refreshed, 1);
  }
  const errors = [], reserved = { current: false };
  await callback('../src/features/batch/BatchReviewWorkspace.tsx', 'action', {
    draft: { groupId: 'stable-id' }, importing: reserved, setBusy() {}, setError: message => errors.push(message),
    setRevision() { assert.fail('failed action must not claim a refresh'); }, batchRequest: async () => { throw new Error('Offline'); },
  })('retry');
  assert.match(errors.at(-1), /Offline/); assert.equal(reserved.current, false);
});

test('live queue polling requests one page, retains progress and emits a resource toast once', async () => {
  const paths = [], groups = [], messages = [], controller = new AbortController();
  const value = { id: 'stable', status: 'WAITING', message: 'Waiting for free GPU memory', total: 5000,
    items: [{ id: 'item', status: 'RUNNING', stage: 'Isolating subject', progress: .12, attempt: 1 }] };
  const poll = callback('../src/features/batch/BatchReviewWorkspace.tsx', 'poll', {
    controller, draft: { groupId: 'stable' }, page: 3, REVIEW_PAGE_SIZE: 48, timer: undefined,
    batchRequest: async path => { paths.push(path); return value; }, setGroup: group => groups.push(group),
    lastMessage: { current: '' }, onNotify: (...args) => messages.push(args), setError() { assert.fail('poll must succeed'); },
    setTimeout: () => 1,
  });
  await poll(); await poll();
  assert.equal(paths[0], '/stable?offset=144&limit=48'); assert.equal(groups[0], value);
  assert.equal(groups[0].items[0].progress, .12); assert.equal(messages.length, 1); assert.equal(messages[0][1], true);
});

test('thumbnail decode queue admits at most two bitmaps and revokes URLs after unmount', async () => {
  const exports = {}, cleanup = [], requests = [], revoked = [];
  const jsx = (type, props) => ({ type, props });
  vm.runInNewContext(compile('../src/features/batch/BatchReviewPreview.tsx'), {
    exports, URL: { revokeObjectURL: value => revoked.push(value) },
    require: name => name === 'react' ? { useState: value => [value, () => {}], useRef: () => ({ current: null }), useEffect: fn => cleanup.push(fn()) }
      : name === 'react/jsx-runtime' ? { jsx, jsxs: jsx }
      : { createReviewPreview: () => new Promise(resolve => requests.push(resolve)) },
  });
  for (let i = 0; i < 8; i++) exports.BatchReviewThumbnail({ file: file(`${i}.png`), label: 'Image' });
  assert.equal(requests.length, 2);
  cleanup.forEach(fn => fn());
  requests[0]({ url: 'blob:a' }); requests[1]({ url: 'blob:b' });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual(revoked.sort(), ['blob:a', 'blob:b']);
  assert.equal(requests.length, 2, 'unmounted queued tasks must not decode');
});


test('manual selection runs next after current request, ahead of the remaining dataset', async () => {
  let images = model.createBatchReview([file('a.jpg'), file('b.jpg'), file('c.jpg'), file('d.jpg')]).images;
  const requests = [];
  const queue = new preparationModule.BatchSubjectPreparation('priority', (id, patch) => {
    images = images.map(item => item.id === id ? { ...item, ...patch } : item);
    queue.sync(images, true);
  }, (source, _signal, force) => new Promise(resolve => requests.push({ source, force, resolve })), async (_id, selected) => selected);
  queue.sync(images, true);
  queue.retry(images[3].id);
  assert.equal(requests.length, 1, 'manual retry must not overlap GPU requests');
  requests[0].resolve(requests[0].source); await settle();
  assert.equal(requests[1].source.name, 'd.jpg'); assert.equal(requests[1].force, true);
  requests[1].resolve(requests[1].source); await settle();
  assert.equal(requests[2].source.name, 'b.jpg');
  const disposed = queue.dispose(); requests[2].resolve(requests[2].source); await disposed;
});

test('small reviews publish Files without requiring OPFS', async () => {
  let images = model.createBatchReview([file('a.jpg'), file('b.jpg')]).images;
  const queue = new preparationModule.BatchSubjectPreparation('small', (id, patch) => {
    images = images.map(item => item.id === id ? { ...item, ...patch } : item);
    queue.sync(images, true);
  }, async source => source);
  queue.sync(images, true); await settle();
  assert.ok(images.every(image => image.preparedFile === image.file));
  await queue.dispose();
});

test('Fusion and Batch reuse exact source selections; manual Auto Select forces fresh selection', async () => {
  let requests = 0;
  const selection = {};
  vm.runInNewContext(compile('../src/components/multiImageSubjectSelection.ts'), {
    exports: selection, File, FormData, Uint8Array, atob,
    fetch: async () => { requests++; return { ok: true, json: async () => ({ rgba_b64: btoa('cutout') }) }; },
  });
  const source = new File(['source'], 'source.jpg', { type: 'image/jpeg' });
  const first = await selection.autoSelectSubject(source);
  assert.equal(await selection.autoSelectSubject(source), first); assert.equal(requests, 1);
  assert.notEqual(await selection.autoSelectSubject(source, undefined, true), first); assert.equal(requests, 2);
  await selection.autoSelectSubject(new File(['different'], 'source.jpg', { type: 'image/jpeg' }));
  assert.equal(requests, 3, 'same filename must never reuse another image mask');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(selection.autoSelectSubject(source, controller.signal)); assert.equal(requests, 3);
  for (let i = 0; i < 21; i++) await selection.autoSelectSubject(new File(['next'], `${i}.jpg`, { type: 'image/jpeg' }));
  await selection.autoSelectSubject(source); assert.equal(requests, 25, 'old cached images must be evicted');
});


test('large collections retain OPFS persistence and remove only their private draft directory', async () => {
  const exports = {}, writes = [], removals = [];
  const root = {
    getDirectoryHandle: async name => { assert.equal(name, 'genie-batch-large'); return {
      getFileHandle: async name => ({ createWritable: async () => ({ write: async value => writes.push(value), close: async () => {} }), getFile: async () => file(name) }),
    }; },
    removeEntry: async (...args) => removals.push(args),
  };
  vm.runInNewContext(compile('../src/features/batch/batchSubjectPreparation.ts'), {
    exports, AbortController, File, require: () => ({}), navigator: { storage: { getDirectory: async () => root } },
  });
  let images = model.createBatchReview(Array.from({ length: 21 }, (_, i) => file(`${i}.jpg`))).images;
  const queue = new exports.BatchSubjectPreparation('large', (id, patch) => {
    images = images.map(item => item.id === id ? { ...item, ...patch } : item); queue.sync(images, true);
  }, async source => source);
  queue.sync(images, true);
  for (let i = 0; i < 40; i++) await settle();
  assert.equal(writes.length, 21); assert.ok(images.every(image => image.preparedFile));
  assert.equal(images[0].preparedFile.name, '0.jpg', 'disk-backed subjects retain their display filename');
  await queue.dispose(); assert.equal(removals.length, 1); assert.equal(removals[0][0], 'genie-batch-large');
});

test('lasso preview maps pan/zoom screen coordinates back into original image pixels', () => {
  const exports = {}; let stateIndex = 0, refIndex = 0, result;
  const states = ['', 1, true, false, { width: 500, height: 400 }, { source: 'fixture', width: 1000, height: 800 }];
  const refs = [{ current: undefined }, { current: null }, { current: { getBoundingClientRect: () => ({ left: 100, top: 50, width: 500, height: 400 }) } }];
  const jsx = (type, props) => ({ type, props });
  vm.runInNewContext(compile('../src/features/batch/BatchReviewPreview.tsx'), {
    exports, require: name => name === 'react' ? {
      useState: value => [states[stateIndex++] ?? (typeof value === 'function' ? value() : value), () => {}],
      useRef: value => refs[refIndex++] ?? { current: value }, useEffect: () => {},
    } : name === 'react/jsx-runtime' ? { jsx, jsxs: jsx } : {},
  });
  const tree = exports.BatchReviewPreview({ url: 'fixture', label: 'Test', reselecting: true, onReselect: (...args) => { result = args; } });
  const props = tree.props.children.props;
  let capture = false;
  const currentTarget = { focus() {}, setPointerCapture() { capture = true; }, hasPointerCapture: () => capture, releasePointerCapture() { capture = false; } };
  const event = (x, y) => ({ button: 0, pointerId: 1, clientX: x, clientY: y, currentTarget, target: { closest: () => null } });
  props.onPointerDown(event(150, 100)); props.onPointerMove(event(400, 100)); props.onPointerMove(event(400, 300)); props.onPointerUp(event(150, 300));
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [[[100, 100], [600, 100], [600, 500]], [100, 100, 600, 500]]);
});

test('tandem progression tracks active running item, viewport loading state, and clean queued labels', () => {
  const items = [
    { id: 'item-1', name: 'Panda 1', kind: 'prompt', status: 'RUNNING', progress: 0.05, stage: 'Generating concept image', seed: 1, attempt: 1 },
    { id: 'item-2', name: 'Panda 2', kind: 'prompt', status: 'QUEUED', progress: 0, stage: '', seed: 2, attempt: 0 },
    { id: 'item-3', name: 'Panda 3', kind: 'prompt', status: 'QUEUED', progress: 0, stage: '', seed: 3, attempt: 0 },
  ];
  const group = { id: 'g', name: 'Pandas', path: 'p', status: 'RUNNING', message: '', total: 3, progress: 0.02, input_kind: 'prompts', mode: 'tandem', settings: model.DEFAULT_BATCH_SETTINGS, requested_workers: 1, effective_workers: 1, counts: { RUNNING: 1, QUEUED: 2 }, items };
  assert.equal(model.selectActiveBatchJob(items, null)?.id, 'item-1');
  assert.equal(model.isBatchViewportLoading(group, items[0], null), true);
  assert.equal(model.batchItemHasPreview(items[0]), false, 'concept image not published yet');
  assert.equal(model.batchItemHasPreview({ ...items[0], progress: 0.1, stage: 'Concept image ready' }), true, 'concept preview published on Concept image ready milestone');
  assert.equal(model.batchItemHasPreview({ ...items[0], progress: 0.15 }), true, 'concept preview published');
  assert.equal(model.batchItemHasPreview(items[1]), false, 'queued prompt item has no preview');
  assert.equal(model.batchItemStatusLabel('QUEUED'), 'Queued');
  assert.equal(model.batchItemStatusLabel('RUNNING'), undefined);
  assert.equal(model.batchItemStatusLabel('SUCCEEDED'), undefined);
  assert.equal(model.batchItemStatusLabel('FAILED'), 'Failed');

  // Sequential step to item-2 after item-1 succeeds.
  const step2 = [
    { ...items[0], status: 'SUCCEEDED', progress: 1, result: { project: 'p1', glb: 'g1', preview: 'img1', vertex_count: 10, triangle_count: 10 } },
    { ...items[1], status: 'RUNNING', progress: 0.03, stage: 'Generating concept image', attempt: 1 },
    items[2],
  ];
  assert.equal(model.selectActiveBatchJob(step2, null)?.id, 'item-2', 'default selection follows tandem running item');
  assert.equal(model.selectActiveBatchJob(step2, 'item-1')?.id, 'item-1', 'explicitly inspected item stays pinned');
  assert.equal(model.isBatchViewportLoading({ ...group, items: step2 }, step2[0], 'item-1'), false, 'inspected completed item shows preview');
  assert.equal(model.isBatchViewportLoading({ ...group, items: step2 }, step2[1], null), true, 'actively running item shows loading visualizer');
  assert.equal(model.batchItemHasPreview(step2[0]), true);

  // WAITING group with 0 running items surfaces clean concise wait reason for the centered pill.
  const waitingItems = items.map(item => ({ ...item, status: 'QUEUED', progress: 0, stage: '', attempt: 0 }));
  const waitingGroup = { ...group, status: 'WAITING', message: 'Waiting for active batch "Old batch" to finish.', counts: { QUEUED: 3 }, items: waitingItems };
  assert.equal(model.isBatchViewportLoading(waitingGroup, waitingItems[0], null), false);
  assert.equal(model.batchWaitingMessage(waitingGroup, waitingItems[0]), 'Waiting for active batch "Old batch" to finish.');
  assert.equal(model.batchWaitingMessage(group, items[1]), undefined, 'running batch shows plain Queued when inspecting a queued item');
  assert.equal(model.batchWaitingMessage({ ...waitingGroup, items: step2 }, step2[0]), undefined, 'completed item preview never shows wait message');
});

test('unified filmstrip renders upper-left numbers, centered Queued text, loading visualizer pill, and overflow arrows', () => {
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  const ReferenceGenerationVisualizer = props => ({ type: 'ReferenceGenerationVisualizer', props });
  const ThumbnailProgressPill = props => ({ type: 'ThumbnailProgressPill', props });
  const reactMock = {
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef: init => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: fn => fn,
  };
  vm.runInNewContext(compile('../src/components/GenerationHistoryRail.tsx'), {
    exports,
    require: name => {
      if (name === 'react') return reactMock;
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      if (name === 'react-dom') return { createPortal: x => x };
      if (name.includes('ReferenceGenerationVisualizer')) return { ReferenceGenerationVisualizer };
      if (name.includes('ThumbnailProgressPill')) return { ThumbnailProgressPill };
      if (name.includes('useDevStore')) return { useDevStore: fn => fn({ experimentalDocumentDock: false }) };
      if (name.includes('useProjectStore')) return { useProjectStore: fn => fn({ meshVersions: [], conceptIterations: [] }) };
      if (name.includes('registry')) return { openDocument: () => {}, projectDocument: () => null };
      return {};
    },
  });

  const walk = (node, visitor) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(item => walk(item, visitor)); return; }
    visitor(node);
    if (typeof node.type === 'function') walk(node.type(node.props || {}), visitor);
    else if (node.props?.children) walk(node.props.children, visitor);
  };

  const tree = exports.GenerationHistoryRail({
    label: 'Independent batch items',
    selectedId: 'a',
    onSelect: () => {},
    hasNextPage: true,
    artifacts: [
      { id: 'a', label: 'Item A', isLoading: true, progress: 42 },
      { id: 'b', label: 'Item B', statusText: 'Queued', statusTone: 'queued' },
    ],
  });

  const badges = [];
  const checks = [];
  const centeredStatuses = [];
  const navArrows = [];
  let compactVisualizer = false;
  let progressPillValue = null;

  walk(tree, node => {
    if (node.type === 'ReferenceGenerationVisualizer' && node.props?.compact) compactVisualizer = true;
    if (node.type === 'ThumbnailProgressPill') progressPillValue = node.props?.progress;
    const cls = String(node.props?.className || '');
    if (cls.includes('artifact-index')) badges.push(node.props.children);
    if (cls.includes('artifact-check')) checks.push(node.props.children);
    if (cls.includes('artifact-status-center')) centeredStatuses.push(node.props.children);
    if (cls.includes('filmstrip-nav-btn')) navArrows.push(node.props['aria-label']);
  });

  assert.deepEqual(badges, [1, 2], '1-based item numbers appear on thumbnails');
  assert.deepEqual(checks, ['✓'], 'selected thumbnail shows checkmark badge');
  assert.deepEqual(centeredStatuses, ['Queued'], 'queued thumbnail shows centered Queued label');
  assert.equal(compactVisualizer, true, 'actively loading thumbnail renders compact loading animation');
  assert.equal(progressPillValue, 42, 'actively loading thumbnail renders centered progress pill');
  assert.deepEqual(navArrows, ['Scroll thumbnails left', 'Scroll thumbnails right'], 'overflowing filmstrip renders left/right navigation arrows');
});

test('batch viewport omits waiting bloat text and counter summary bars', () => {
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  vm.runInNewContext(compile('../src/features/batch/BatchReviewPreview.tsx'), {
    exports,
    require: name => name === 'react' ? {
      useState: value => [typeof value === 'function' ? value() : value, () => {}],
      useRef: value => ({ current: value }),
      useEffect: () => {},
    } : name === 'react/jsx-runtime' ? { jsx, jsxs: jsx } : {},
  });
  const waitingTree = exports.BatchReviewPreview({ label: 'Waiting item', waiting: true });
  assert.equal(JSON.stringify(waitingTree).includes('Item previews appear here as processing runs.'), false);

  const workspaceSrc = readFileSync(new URL('../src/features/batch/BatchReviewWorkspace.tsx', import.meta.url), 'utf8');
  assert.equal(workspaceSrc.includes('br-job-summary'), false, 'top queued/running counter bar must be removed');
  assert.equal(workspaceSrc.includes('br-item-detail'), false, 'raw prompt + queued · Waiting dump must be removed');
  assert.equal(workspaceSrc.includes('details className="br-processing"'), false, 'processing mode must be always visible, not collapsed in details');
  const toolbarMatch = workspaceSrc.match(/<header className="br-toolbar"[\s\S]*?<\/header>/);
  assert.ok(toolbarMatch, 'toolbar exists');
  assert.equal(toolbarMatch[0].includes('Open in editor'), false, 'Open in editor must not hijack top-left toolbar');
});

test('two-stage prompt batches stop after concepts, unlock 3D generation, and support Tandem vs Simultaneous', async () => {
  const promptDraft = model.createBatchReview('2 | Warhammer soldier');
  const promptRun = submission(promptDraft);
  await promptRun.start();
  assert.equal(promptRun.calls[0][1].stop_after_concepts, true, 'prompt batch enters Stage 1 concept review');

  const imageDraft = model.createBatchReview([file('hero.png')]);
  imageDraft.images[0].preparedFile = imageDraft.images[0].file;
  const imageRun = submission(imageDraft);
  await imageRun.start();
  assert.equal(imageRun.calls[0][1].stop_after_concepts, false, 'image batch does not stop after concepts');

  const conceptItems = [
    { id: 'c1', name: 'Soldier 1', kind: 'prompt', phase: 'concepts', status: 'CONCEPT_READY', progress: 1, stage: 'Concept image ready', seed: 1, attempt: 1, result: { phase: 'concepts', preview: 'p1.png' } },
    { id: 'c2', name: 'Soldier 2', kind: 'prompt', phase: 'concepts', status: 'CONCEPT_READY', progress: 1, stage: 'Concept image ready', seed: 2, attempt: 1, result: { phase: 'concepts', preview: 'p2.png' } },
    { id: 'c3', name: 'Soldier 3', kind: 'prompt', phase: 'mesh', status: 'SUCCEEDED', progress: 1, stage: 'Saved', seed: 3, attempt: 1, result: { project: 'items/c3/attempt-0001/project.genie3d', glb: 'items/c3/attempt-0001/model.glb', preview: 'p3.png' } },
  ];
  const awaitingGroup = {
    id: 'grp-1', name: 'Warhammer', path: 'C:/Groups/grp-1/batch.json', status: 'AWAITING_3D', message: '',
    total: 3, progress: 0.33, input_kind: 'prompts', mode: 'tandem', settings: model.DEFAULT_BATCH_SETTINGS,
    stop_after_concepts: true, requested_workers: 1, effective_workers: 1,
    counts: { CONCEPT_READY: 2, SUCCEEDED: 1 }, items: conceptItems,
  };
  assert.equal(model.isAwaiting3D(awaitingGroup), true);
  assert.equal(model.batchItemHasPreview(conceptItems[0]), true, 'CONCEPT_READY shows concept preview');
  assert.equal(model.batchItemHasPreview({ ...conceptItems[0], phase: 'mesh', status: 'QUEUED', progress: 0, result: undefined }), true, 'Stage 2 mesh queued item retains concept preview');
  assert.equal(model.selectActiveBatchJob(conceptItems, null)?.id, 'c1');
  assert.throws(() => api.childProjectPath(awaitingGroup, conceptItems[0]), /not ready/, 'CONCEPT_READY item without project must not open in editor');
  assert.match(api.childProjectPath(awaitingGroup, conceptItems[2]), /project\.genie3d$/);

  assert.deepEqual({ ...model.resolveExecutionPlan('parallel', { simultaneous_workers: 2, estimated_capacity: 2 }) }, { mode: 'parallel', workers: 2 });
  assert.deepEqual({ ...model.resolveExecutionPlan('parallel', { simultaneous_workers: 1, estimated_capacity: 1 }) }, { mode: 'tandem', workers: 1 }, 'falls back to tandem when GPU only fits 1 worker');
  assert.deepEqual({ ...model.resolveExecutionPlan('tandem', { simultaneous_workers: 3, estimated_capacity: 3 }) }, { mode: 'tandem', workers: 1 });

  // Stage 2 generate-3d callback: all ready items in Simultaneous mode, subset via exclusion, and single item.
  const calls = [];
  const started3D = [];
  let updatedGroup = null;
  let rev = 0;
  const makeGenerate3D = (excluded = new Set(), mode = 'parallel', cap = { simultaneous_workers: 2, estimated_capacity: 2 }) =>
    callback('../src/features/batch/BatchReviewWorkspace.tsx', 'generate3D', {
      draft: { ...promptDraft, groupId: 'grp-1', mode, workers: 2, manualOverride: false, settings: { ...model.DEFAULT_BATCH_SETTINGS, octree_res: 256 } },
      group: awaitingGroup,
      capacity: cap,
      excludedFor3D: excluded,
      importing: { current: false },
      resolveExecutionPlan: model.resolveExecutionPlan,
      setBusy() {},
      setError: msg => { if (msg) calls.push(['error', msg]); },
      setGroup: value => { updatedGroup = value; },
      setSelectedJob() {},
      setRevision: fn => { rev = fn(rev); },
      onStart3D: (group, focusId) => { started3D.push([group.id, focusId]); },
      batchRequest: async (path, init) => {
        const parsed = JSON.parse(init.body);
        calls.push([path, parsed]);
        return { ...awaitingGroup, status: 'RUNNING', mode: parsed.mode, effective_workers: parsed.workers };
      },
    });

  await makeGenerate3D(new Set(), 'parallel')();
  assert.equal(calls[0][0], '/grp-1/generate-3d');
  assert.equal(calls[0][1].mode, 'parallel');
  assert.equal(calls[0][1].workers, 2);
  assert.equal(calls[0][1].item_ids, undefined, 'no exclusions queues all CONCEPT_READY items');
  assert.equal(updatedGroup.status, 'RUNNING');
  assert.equal(rev, 1);
  assert.deepEqual(started3D[0], ['grp-1', 'c1'], 'transitions straight into Viewport3D after generate-3d');

  await makeGenerate3D(new Set(['c2']), 'tandem')();
  assert.deepEqual(calls[1][1].item_ids, ['c1'], 'excluded items are omitted from Stage 2');
  assert.equal(calls[1][1].mode, 'tandem');
  assert.equal(calls[1][1].workers, 1);

  await makeGenerate3D(new Set(), 'parallel')(['c2']);
  assert.deepEqual(calls[2][1].item_ids, ['c2'], 'single-item trigger targets only that item');
  assert.deepEqual(started3D[2], ['grp-1', 'c2'], 'single-item generate-3d focuses that item in Viewport3D');
});

test('smart group naming, Viewport3D group routing, hydration, and retired legacy batch modal', () => {
  assert.equal(model.deriveBatchGroupName({ kind: 'prompts', prompts: [{ prompt: 'Panda with a hat — studio lighting' }] }), 'Panda with a hat');
  assert.equal(model.deriveBatchGroupName({ kind: 'images', images: [{ file: file('warhammer_soldier_01.png') }] }), 'warhammer soldier 01');
  const promptDraft = model.createBatchReview('2 | Crystal dragon, emerald wings');
  assert.equal(promptDraft.name, 'Crystal dragon');
  const imageDraft = model.createBatchReview([file('mech_walker.png')]);
  assert.equal(imageDraft.name, 'mech walker');

  const groupWithDir = {
    id: 'grp-2', name: 'Panda with a hat', path: 'C:\\Projects\\Groups\\grp-2\\batch.json',
    directory: 'C:\\Projects\\Groups\\grp-2',
    status: 'AWAITING_3D', message: '', total: 2, progress: 0.5, input_kind: 'prompts', mode: 'tandem',
    settings: model.DEFAULT_BATCH_SETTINGS, stop_after_concepts: true, requested_workers: 1, effective_workers: 1,
    counts: { CONCEPT_READY: 1, SUCCEEDED: 1 },
    items: [
      { id: 'i1', name: 'Panda 1', kind: 'prompt', phase: 'concepts', status: 'CONCEPT_READY', progress: 1, stage: 'Concept ready', seed: 1, attempt: 1, result: { phase: 'concepts', preview: 'p1.png' } },
      { id: 'i2', name: 'Panda 2', kind: 'prompt', phase: 'mesh', status: 'SUCCEEDED', progress: 1, stage: 'Saved', seed: 2, attempt: 1, result: { project: 'items/i2/attempt-0001/project.genie3d', preview: 'p2.png' } },
    ],
  };
  assert.equal(api.childProjectPath(groupWithDir, groupWithDir.items[1]), 'C:\\Projects\\Groups\\grp-2\\items\\i2\\attempt-0001\\project.genie3d');
  assert.equal(model.shouldOpenBatchItemInViewport(groupWithDir, groupWithDir.items[1]), true, 'SUCCEEDED 3D item opens in Viewport3D');
  assert.equal(model.shouldOpenBatchItemInViewport(groupWithDir, groupWithDir.items[0]), false, 'CONCEPT_READY item opens in BatchReviewWorkspace');
  assert.equal(
    model.shouldOpenBatchItemInViewport(
      { ...groupWithDir, status: 'RUNNING' },
      { ...groupWithDir.items[0], phase: 'mesh', status: 'RUNNING', progress: 0.4, result: undefined },
    ),
    true,
    'active Stage 2 mesh item opens in Viewport3D',
  );

  const hydrated = model.hydrateBatchReviewDraft(groupWithDir, 'i1');
  assert.equal(hydrated.groupId, 'grp-2');
  assert.equal(hydrated.name, 'Panda with a hat');
  assert.equal(hydrated.selectedId, 'i1');

  const workspaceSrc = readFileSync(new URL('../src/features/batch/BatchReviewWorkspace.tsx', import.meta.url), 'utf8');
  assert.equal(workspaceSrc.includes('Open saved collection'), false, 'Open saved collection button must be removed');
  assert.equal(workspaceSrc.includes('Open in editor'), false, 'Open in editor button must be removed');

  const appSrc = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.equal(appSrc.includes('<BatchWorkspace'), false, 'legacy BatchWorkspace modal must not be mounted in App.tsx');
  assert.equal(appSrc.includes('>Batch processing</button>'), false, 'floating corner Batch processing launcher must be removed');
  assert.match(appSrc, /window\.addEventListener\('genie:open-group-item'/);
  assert.match(appSrc, /batchGroup=\{activeBatchGroup\}/);
  assert.match(appSrc, /onOpenBatchReferences=/);

  const viewportSrc = readFileSync(new URL('../src/components/Viewport3D.tsx', import.meta.url), 'utf8');
  assert.match(viewportSrc, /label="Batch 3D models"/);
  assert.match(viewportSrc, /<ReferenceGenerationVisualizer/);
  assert.match(viewportSrc, /onOpenBatchReferences/);
});

test('BatchReviewWorkspace provides Back exit, completed-item Open project actions, auto-bounce guard, and Tauri folder picker', () => {
  const viewportSrc = readFileSync(new URL('../src/components/Viewport3D.tsx', import.meta.url), 'utf8');
  assert.match(viewportSrc, /onClick=\{onOpenBatchReferences\}[\s\S]*<span>Batch<\/span>/);

  const reviewSrc = readFileSync(new URL('../src/features/batch/BatchReviewWorkspace.tsx', import.meta.url), 'utf8');
  assert.match(reviewSrc, /className="btn btn-ghost br-back-btn"/);
  assert.match(reviewSrc, /onClick=\{\(\) => \{ if \(!busy\) onClose\(\); \}\}/);
  assert.match(reviewSrc, /const openChildProject = \(item: BatchItem\) =>/);
  assert.match(reviewSrc, /canOpenSelectedProject \? 'Open project →' : 'Batch complete'/);
  assert.match(reviewSrc, /className="br-card-actions"[\s\S]*Open project/);
  assert.match(reviewSrc, /if \(!open\) \{\s*startedFromDraftRef\.current = false;\s*return;\s*\}/);
  assert.match(reviewSrc, /autoEntered3DRef\.current = group\.id;\s*startedFromDraftRef\.current = false;/);

  const workspaceSrc = readFileSync(new URL('../src/features/batch/BatchWorkspace.tsx', import.meta.url), 'utf8');
  assert.match(workspaceSrc, /invoke<PickedFolderResult \| null>\('pick_folder_images'\)/);
  assert.match(workspaceSrc, /isTauri\(\) \?/);
  assert.match(workspaceSrc, /webkitdirectory/);
});
