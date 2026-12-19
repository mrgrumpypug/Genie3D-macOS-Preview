import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';

function setup({ fetch, pick = () => 'C:/Projects/Cutter.genie3d' } = {}) {
  const remembered = [], writes = [], calls = [];
  const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const helpers = {};
  vm.runInNewContext(compile('../src/features/cookie-cutter/project.ts'), { exports: helpers, structuredClone,
    require: () => ({ decodeCutterImage: async blob => { if (await blob.text() === 'broken') throw new Error('Invalid image'); return { blob, width: 12, height: 12 }; } }) });
  const exports = {};
  const http = async (url, options) => {
    calls.push(url);
    if (fetch) return fetch(url, options);
    if (url.endsWith('/format')) return { ok: true, json: async () => ({ format_version: 2, capabilities: { cookie_cutter: 1 } }) };
    if (url.endsWith('/save')) {
      writes.push(options.body);
      return { ok: true, json: async () => ({ status: 'ok', path: options.body.get('destination_path'), manifest: { format_version: 2, required_capabilities: { cookie_cutter: 1 } } }) };
    }
    return { ok: true, json: async () => ({}) };
  };
  vm.runInNewContext(compile('../src/store/useProjectStore.ts'), { exports, Blob, File, URL, FormData, fetch: http,
    Uint8Array, crypto, Date, setTimeout() {}, console: { warn() {}, error() {} },
    require: name => name === 'zustand' ? { create } : name.endsWith('/cookie-cutter/project') ? helpers
      : name.includes('useProjectLibraryStore') ? { useProjectLibraryStore: { getState: () => ({ remember: path => remembered.push(path) }) } }
      : name.includes('useMediaLibraryStore') ? { useMediaLibraryStore: { getState: () => ({ refresh: async () => {} }) } }
      : { isTauri: () => true, invoke: async () => pick() },
  });
  return { store: exports.useProjectStore, helpers, remembered, writes, calls };
}
const snapshot = () => ({ schema_version: 1, design: { version: 1, name: 'Cutter', points: [[100, 100], [900, 100], [900, 900]],
  settings: { size: 120, height: 16, wall: 1.4, edge: .6, rim: 4 }, curvature: .8, cornerPoints: [0],
  details: { mode: 'stamp', width: .8, setback: 2, relief: 3, paths: [{ points: [[300, 400], [500, 300]], closed: false, corners: [1] }] } },
  sourceName: 'reference.png', prompt: 'Stored prompt', editor: { mode: 'alpha', threshold: 128, tolerance: 3, detailThreshold: 160, minimumLength: 8, editDetails: true, preview: false, raw: null },
  images: { original: { blob: new Blob(['original'], { type: 'image/png' }), width: 12, height: 12 }, image: { blob: new Blob(['prepared'], { type: 'image/png' }), width: 12, height: 12 } } });

test('cutter Save and Save As package editable state and images and retain real file identity', async () => {
  let path = 'C:/Projects/Cutter.genie3d', picks = 0;
  const { store, writes, remembered } = setup({ pick: () => { picks++; return path; } });
  store.setState({ projectPath: 'C:/PreviousFolder' });
  const project = snapshot();
  store.getState().updateCutterProject(project);
  assert.equal(store.getState().isDirty, true);
  assert.equal(await store.getState().saveProject(), true);
  const state = JSON.parse(writes[0].get('project_state_json'));
  assert.deepEqual(state.cookie_cutter.design, project.design);
  assert.equal(writes[0].getAll('cutter_files').length, 2);
  assert.equal(await writes[0].getAll('cutter_files')[1].text(), 'prepared');
  assert.equal(store.getState().isDirty, false);
  assert.equal(remembered[0], path);
  store.getState().updateCutterProject({ ...project, design: { ...project.design, settings: { ...project.design.settings, size: 130 } } });
  assert.equal(await store.getState().saveProject(), true);
  assert.equal(picks, 1, 'Save reuses the exact saved path');
  assert.equal(writes[1].get('destination_path'), path);
  path = 'C:/Elsewhere/Copy.genie3d';
  assert.equal(await store.getState().saveProject(true), true);
  assert.equal(picks, 2);
  assert.equal(store.getState().projectFilePath, path);
});

test('cancelled picker, old backend and failed write retain the editable document and dirty state', async () => {
  for (const mode of ['cancel', 'old', 'fail']) {
    let write = false;
    const context = setup({ pick: () => mode === 'cancel' ? null : 'C:/Projects/Cutter.genie3d', fetch: async url => {
      if (url.endsWith('/format')) return { ok: true, json: async () => ({ format_version: 2, capabilities: mode === 'old' ? {} : { cookie_cutter: 1 } }) };
      write = true; return { ok: false, status: 500 };
    } });
    const project = snapshot();
    context.store.getState().updateCutterProject(project);
    assert.equal(await context.store.getState().saveProject(), false);
    assert.equal(context.store.getState().cutterProject, project);
    assert.equal(context.store.getState().isDirty, true);
    assert.equal(context.store.getState().projectFilePath, '');
    assert.equal(write, mode === 'fail');
  }
});

test('saving an unfinished design succeeds; newer edits remain unsaved and guarded', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { store } = setup({ fetch: async (url, options) => {
    if (url.endsWith('/format')) return { ok: true, json: async () => ({ format_version: 2, capabilities: { cookie_cutter: 1 } }) };
    await pending;
    return { ok: true, json: async () => ({ status: 'ok', path: options.body.get('destination_path'), manifest: { format_version: 2, required_capabilities: { cookie_cutter: 1 } } }) };
  } });
  const project = snapshot(); project.design.points = [];
  store.getState().updateCutterProject(project);
  const save = store.getState().saveProject();
  await new Promise(resolve => setImmediate(resolve));
  store.getState().updateCutterProject({ ...project, design: { ...project.design, name: 'Newer edit' } });
  release(); assert.equal(await save, true);
  assert.equal(store.getState().isDirty, true);
  let reset = false;
  const guard = store.getState().requestAction('New project?', () => { reset = true; store.getState().clearProjectSession(); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.getState().isCloseGuardOpen, true);
  store.getState().closeCloseGuard();
  assert.equal(await guard, false);
  assert.equal(reset, false);
  assert.equal(store.getState().cutterProject.design.name, 'Newer edit');
});

test('import restores all cutter assets before switching; broken images preserve the previous session', async () => {
  for (const broken of [false, true]) {
    const project = snapshot();
    let helpers;
    const { store, helpers: loadedHelpers } = setup({ fetch: async (url, options) => {
      if (url.endsWith('/import')) return { ok: true, json: async () => ({ import_id: 'fixture', file_entries: [], project: { name: 'Saved', revision: 7, cookie_cutter: helpers.cutterProjectMetadata(project) } }) };
      if (url.includes('/asset?')) return new Response(broken ? 'broken' : 'restored');
      return { ok: true };
    } });
    helpers = loadedHelpers;
    store.getState().recordMeshVersion('blob:original', new Blob(['original mesh']));
    const session = store.getState().documentSessionId;
    if (broken) {
      await assert.rejects(store.getState().importProject(new File(['zip'], 'saved.genie3d')), /Invalid image/);
      assert.equal(store.getState().documentSessionId, session);
      assert.equal(store.getState().meshVersions.length, 1);
    } else {
      await store.getState().importProject(new File(['zip'], 'saved.genie3d'));
      assert.notEqual(store.getState().documentSessionId, session);
      assert.equal(store.getState().cutterProject.design.details.mode, 'stamp');
      assert.equal(store.getState().cutterProject.images.original.width, 12);
      assert.equal(store.getState().meshVersions.length, 0);
      assert.equal(store.getState().isDirty, false);
      store.getState().clearProjectSession();
      assert.equal(store.getState().cutterProject, null);
    }
  }
});
