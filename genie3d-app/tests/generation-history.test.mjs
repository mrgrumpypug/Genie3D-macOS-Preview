import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';
import { randomUUID } from 'node:crypto';

function project(fetch = async () => { throw new Error('Unexpected request'); }) {
  const exports = {};
  const source = readFileSync(new URL('../src/store/useProjectStore.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } });
  vm.runInNewContext(outputText, { exports, Blob, File, URL, FormData, fetch, console,
    crypto: { randomUUID }, Date, setTimeout, clearTimeout,
    require: name => name === 'zustand' ? { create } : name.includes('useProjectLibraryStore') ? { useProjectLibraryStore: { getState: () => ({ remember() {} }) } } : name.includes('useMediaLibraryStore') ? { useMediaLibraryStore: { getState: () => ({ refresh: async () => {} }) } } : { isTauri: () => false },
  });
  return exports.useProjectStore;
}

test('five rerolls append concepts and selecting history preserves images and masks', () => {
  const store = project();
  const first = new Blob(['first']);
  store.getState().recordConceptIteration(first, 'blob:first', 'chair');
  const id = store.getState().activeConceptId;
  const mask = new Blob(['mask']);
  store.getState().updateConceptMask(id, mask, 'blob:mask');
  for (let i = 0; i < 5; i++) store.getState().recordConceptIteration(new Blob([String(i)]), `blob:${i}`, 'chair');
  assert.equal(store.getState().conceptIterations.length, 6);
  assert.equal(new Set(store.getState().conceptIterations.map(c => c.id)).size, 6);
  for (const item of store.getState().conceptIterations) {
    store.getState().setActiveConceptId(item.id);
    assert.equal(store.getState().activeConceptId, item.id);
    assert.equal(store.getState().conceptIterations.length, 6);
  }
  const restored = store.getState().conceptIterations.find(c => c.id === id);
  assert.equal(restored.blob, first);
  assert.equal(restored.maskBlob, mask);
});

test('failed save stays dirty and exposes its error', async () => {
  const store = project(async url => url.endsWith('/format')
    ? { ok: true, json: async () => ({ format_version: 2 }) } : { ok: false, status: 500 });
  store.getState().incrementRevision();
  assert.equal(await store.getState().saveProject(), false);
  assert.equal(store.getState().isDirty, true);
  assert.equal(store.getState().savedRevision, 0);
  assert.equal(store.getState().saveSuccessFeedback, false);
  assert.match(store.getState().saveError, /500/);
});

test('older backend is rejected before it can overwrite a project', async () => {
  const requests = [];
  const store = project(async url => {
    requests.push(url);
    return { ok: false, status: 404 };
  });
  store.getState().incrementRevision();
  assert.equal(await store.getState().saveProject(), false);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].endsWith('/project/format'));
  assert.equal(store.getState().isDirty, true);
  assert.match(store.getState().saveError, /No project was overwritten/);
});

test('save includes all meshes, concept masks and original upload; later edits stay dirty', async () => {
  let payload;
  const store = project(async (_url, options) => {
    if (_url.endsWith('/format')) return { ok: true, json: async () => ({ format_version: 2 }) };
    payload = options.body;
    store.getState().incrementRevision();
    return { ok: true, json: async () => ({ status: 'ok', manifest: { format_version: 2 } }) };
  });
  const image = new File(['original'], 'image.png');
  store.getState().setSourceAsset({ file: image });
  store.getState().recordConceptIteration(image, 'blob:concept');
  const conceptId = store.getState().activeConceptId;
  store.getState().updateConceptMask(conceptId, new Blob(['mask']), 'blob:mask', 3);
  for (let i = 0; i < 3; i++) store.getState().recordMeshVersion(`blob:mesh${i}`, new Blob([`mesh${i}`]));
  const firstMesh = store.getState().meshVersions[0];
  store.getState().setActiveMeshId(firstMesh.id);
  const revision = store.getState().currentRevision;
  assert.equal(await store.getState().saveProject(), true);
  assert.equal(payload.getAll('mesh_files').length, 3);
  assert.equal(await payload.get('source_image').text(), 'original');
  assert.equal(await payload.get('concept_mask_files').text(), 'mask');
  const metadata = JSON.parse(payload.get('project_state_json'));
  assert.equal(metadata.active_mesh_id, firstMesh.id);
  assert.equal(metadata.meshes[0].source_concept_id, conceptId);
  assert.equal(metadata.concepts[0].id, conceptId);
  assert.equal(store.getState().savedRevision, revision);
  assert.equal(store.getState().isDirty, true);
});

test('selection and mask updates preserve ingestion File identity until source changes', () => {
  let state = { conceptIterations: [{ id: 'a', url: 'blob:a', blob: new Blob(['a']) }], activeConceptId: 'a', meshVersions: [] };
  let hookIndex = 0;
  const memos = [];
  const stop = new Error('captured source before canvas mount');
  const react = {
    useMemo(fn, deps) {
      const index = hookIndex++;
      const previous = memos[index];
      if (!previous || deps.some((dep, i) => dep !== previous.deps[i])) memos[index] = { value: fn(), deps };
      return memos[index].value;
    },
    useRef() { throw stop; },
  };
  const exports = {};
  const { outputText } = ts.transpileModule(readFileSync(new URL('../src/components/SegmentView.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  });
  vm.runInNewContext(outputText, { exports, File,
    require: name => name === 'react' ? react : name.includes('useProjectStore') ? { useProjectStore: () => state } : {},
  });
  const render = () => {
    hookIndex = 0;
    assert.throws(() => exports.SegmentView({}), error => error === stop);
    return memos[0].value;
  };
  const initial = render();
  assert.equal(render(), initial);
  state = { ...state, conceptIterations: [{ ...state.conceptIterations[0], maskRevision: 1 }] };
  assert.equal(render(), initial);
  state = { ...state, conceptIterations: [{ id: 'b', url: 'blob:b', blob: new Blob(['b']) }], activeConceptId: 'b' };
  assert.notEqual(render(), initial);
});

test('mesh switching retains each original and its own sculpt snapshot without inference', () => {
  const store = project();
  const originals = [new Blob(['original-a']), new Blob(['original-b'])];
  originals.forEach((blob, index) => store.getState().recordMeshVersion(`blob:${index}`, blob));
  const [a, b] = store.getState().meshVersions;
  const sculpt = new Blob(['sculpt-a']);
  store.getState().snapshotMesh(a.id, sculpt);
  store.getState().updateMeshPreview(a.id, 'data:image/png;base64,AA==');
  store.getState().setActiveMeshId(a.id);
  store.getState().setActiveMeshId(b.id);
  store.getState().setActiveMeshId(a.id);
  const saved = store.getState().meshVersions[0];
  assert.equal(saved.blob, originals[0]);
  assert.equal(saved.editedBlob, sculpt);
  assert.ok(saved.editedUrl.startsWith('blob:'));
  assert.equal(store.getState().meshVersions[1].editedBlob, undefined);
  assert.equal(store.getState().activeMeshId, a.id);
  store.getState().setActiveMeshId('missing');
  assert.equal(store.getState().activeMeshId, a.id);
});

test('completed mesh keeps its submitted source even after the selected concept changes', () => {
  const store = project();
  store.getState().recordConceptIteration(new Blob(['first']), 'blob:first');
  const submitted = store.getState().activeConceptId;
  store.getState().recordConceptIteration(new Blob(['second']), 'blob:second');
  store.getState().recordMeshVersion('blob:mesh', new Blob(['mesh']), undefined, undefined, undefined,
    { sourceConceptId: submitted, generation: { steps: 20, model_version: '2.1' } });
  assert.equal(store.getState().meshVersions[0].sourceConceptId, submitted);
  assert.equal(store.getState().meshVersions[0].generation.steps, 20);
});

test('camera navigation state stays with its mesh and rejects invalid values', () => {
  const store = project();
  store.getState().recordMeshVersion('blob:a', new Blob(['a']));
  store.getState().recordMeshVersion('blob:b', new Blob(['b']));
  const [a, b] = store.getState().meshVersions;
  const camera = { position: [2, 3, 5], target: [0.2, 0.4, 0], zoom: 1.5 };
  store.getState().updateMeshCamera(a.id, camera);
  store.getState().setActiveMeshId(b.id);
  store.getState().setActiveMeshId(a.id);
  assert.equal(store.getState().meshVersions[0].camera, camera);
  assert.equal(store.getState().meshVersions[1].camera, undefined);
  store.getState().updateMeshCamera(a.id, { ...camera, zoom: NaN });
  assert.equal(store.getState().meshVersions[0].camera, camera);
});

test('multi-image intake bounds count and rejects oversized files before preview decoding', () => {
  const exports = {};
  const source = readFileSync(new URL('../src/components/multiImageFiles.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } });
  vm.runInNewContext(outputText, { exports });
  const image = index => new File(['ok'], `${index}.png`, { type: 'image/png' });
  const bounded = exports.appendMultiImageFiles([], Array.from({ length: 22 }, (_, index) => image(index)));
  assert.equal(bounded.files.length, 20);
  assert.match(bounded.error, /at most 20/i);
  const oversized = new File(['x'], 'huge.png', { type: 'image/png' });
  Object.defineProperty(oversized, 'size', { value: 33 * 1024 * 1024 });
  const rejected = exports.appendMultiImageFiles([], [oversized]);
  assert.equal(rejected.files.length, 0);
  assert.match(rejected.error, /32 MiB/i);
  const staged = exports.appendMultiImageFiles([], Array.from({ length: 6 }, (_, index) => image(index)), 4);
  assert.equal(staged.files.length, 4);
  assert.match(staged.error, /at most 4/i);
  assert.equal(exports.imageIntakeRoute(1), 'single');
  assert.equal(exports.imageIntakeRoute(2), 'multiview');
  assert.equal(exports.imageIntakeRoute(4), 'multiview');
  assert.equal(exports.imageIntakeRoute(5), 'multiview');
  assert.equal(exports.imageIntakeRoute(20), 'multiview');
  assert.equal(exports.imageIntakeRoute(21), 'none');
});

test('embedded-view detection extracts panels and separated subjects without splitting a single subject', () => {
  const exports = {};
  const source = readFileSync(new URL('../src/components/multiViewExtraction.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } });
  vm.runInNewContext(outputText, { exports, Uint8Array, Uint8ClampedArray, Int32Array, Math });
  const makeImage = (width, height, background) => ({
    width,
    height,
    data: new Uint8ClampedArray(Array.from({ length: width * height }, () => [...background, 255]).flat()),
  });
  const fill = (image, x, y, width, height, color) => {
    for (let row = y; row < y + height; row += 1) {
      for (let column = x; column < x + width; column += 1) {
        const index = (row * image.width + column) * 4;
        image.data.set([...color, 255], index);
      }
    }
  };

  const panels = makeImage(240, 120, [18, 18, 18]);
  fill(panels, 8, 8, 103, 104, [238, 238, 238]);
  fill(panels, 129, 8, 103, 104, [238, 238, 238]);
  assert.equal(exports.detectEmbeddedViews(panels).length, 2);

  const sketchSheet = makeImage(240, 120, [250, 250, 250]);
  fill(sketchSheet, 28, 24, 56, 76, [30, 30, 30]);
  fill(sketchSheet, 154, 24, 56, 76, [30, 30, 30]);
  assert.equal(exports.detectEmbeddedViews(sketchSheet).length, 2);

  const single = makeImage(240, 120, [250, 250, 250]);
  fill(single, 75, 20, 90, 82, [30, 30, 30]);
  assert.equal(exports.detectEmbeddedViews(single).length, 0);

  const singleOnBase = makeImage(240, 160, [250, 250, 250]);
  fill(singleOnBase, 82, 18, 76, 88, [30, 30, 30]);
  fill(singleOnBase, 76, 118, 88, 24, [30, 30, 30]);
  assert.equal(exports.detectEmbeddedViews(singleOnBase).length, 0);
});

test('multi-photo subject-review helpers track usable automatic cutouts', () => {
  const exports = {};
  const source = readFileSync(new URL('../src/components/multiImageSubjectSelection.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } });
  vm.runInNewContext(outputText, { exports });
  const sources = [0, 1, 2].map(index => new File(['source'], `${index}.png`, { type: 'image/png', lastModified: index + 1 }));
  const selected = sources.map((source, index) => ({
    source,
    selectedFile: new File(['cutout'], `${index}-subject.png`, { type: 'image/png' }),
    status: 'ready',
    reviewed: index === 0,
  }));
  assert.equal(exports.subjectReviewKey(sources[0]), exports.subjectReviewKey(sources[0]));
  assert.notEqual(exports.subjectReviewKey(sources[0]), exports.subjectReviewKey(new File([sources[0]], sources[0].name, { lastModified: 1 })));
  assert.equal(exports.priorReviewsComplete(selected, 1), true);
  assert.equal(exports.priorReviewsComplete(selected, 2), false);
  assert.equal(exports.allSubjectReviewsComplete(selected), false);
  selected[1].reviewed = true;
  selected[2].reviewed = true;
  assert.equal(exports.allSubjectReviewsComplete(selected), true);
  selected[1].status = 'error';
  assert.equal(exports.allSubjectReviewsComplete(selected), false);
});

test('multi-image subject selection returns a PNG cutout without starting interactive precache', async () => {
  const exports = {};
  const source = readFileSync(new URL('../src/components/multiImageSubjectSelection.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } });
  let submitted;
  const fetch = async (_url, options) => {
    submitted = options.body;
    return { ok: true, json: async () => ({ rgba_b64: btoa('png') }) };
  };
  vm.runInNewContext(outputText, { exports, File, FormData, Uint8Array, atob, fetch });
  const cutout = await exports.autoSelectSubject(new File(['source'], 'chair.jpg', { type: 'image/jpeg', lastModified: 7 }));
  assert.equal(cutout.name, 'chair-subject.png');
  assert.equal(cutout.type, 'image/png');
  assert.equal(submitted.get('mode'), 'auto');
  assert.equal(submitted.get('precache_interactive'), 'false');
});

test('opening restores stable IDs, masks and active sculpt; failed asset leaves old document intact', async () => {
  let failAsset = false;
  let released = 0;
  const store = project(async (url, options) => {
    if (url.endsWith('/project/import')) return { ok: true, json: async () => ({
      import_id: 'test', file_entries: ['sculpt/current.glb'],
      project: { name: 'Restored', revision: 8, active_concept_id: 'c', active_mesh_id: 'm',
        concepts: [{ id: 'c', path: 'image', mask_path: 'mask', mask_revision: 3 }],
        meshes: [{ id: 'm', path: 'original', source_concept_id: 'c', generation: { steps: 20 } }] },
    }) };
    if (options?.method === 'DELETE') { released++; return { ok: true }; }
    const path = new URL(url).searchParams.get('entry');
    return { ok: !failAsset, blob: async () => new Blob([path]) };
  });
  await store.getState().importProject(new File(['zip'], 'test.genie3d'));
  assert.equal(store.getState().projectName, 'Restored');
  assert.equal(store.getState().activeMeshId, 'm');
  assert.equal(await store.getState().meshVersions[0].editedBlob.text(), 'sculpt/current.glb');
  assert.equal(await store.getState().conceptIterations[0].maskBlob.text(), 'mask');
  assert.equal(store.getState().isDirty, false);
  assert.equal(released, 1);
  const previousMeshes = store.getState().meshVersions;
  failAsset = true;
  await assert.rejects(store.getState().importProject(new File(['broken'], 'broken.genie3d')));
  assert.equal(store.getState().meshVersions, previousMeshes);
  assert.equal(released, 2);
});
