import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';

function setup(fetch, invoke = async () => true, exportNativeFbx = async () => { throw new Error('Unexpected FBX export'); }) {
  const exports = {};
  const source = readFileSync(new URL('../src/store/useProjectStore.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(code, { exports, Blob, File, URL, FormData, AbortController, fetch,
    console, setTimeout, clearTimeout, crypto, Date,
    require: name => name === 'zustand' ? { create } : name.includes('nativeFbx') ? { exportNativeFbx } : { isTauri: () => true, invoke } });
  const store = exports.useProjectStore;
  store.setState({ exportFilename: 'edited.glb', exportLocation: 'C:\\test-exports' });
  return store;
}

test('export uploads current geometry and waits for a verified write before success', async () => {
  let body;
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const invokes = [];
  const store = setup(async (url, options) => { assert.match(url, /export\/upload$/); body = options.body; return pending; },
    async (command, args) => { invokes.push([command, args]); return true; });
  const run = store.getState().runExport('stl', async () => new Blob(['actual edited GLB']));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.getState().exportResult, null);
  assert.equal(await body.get('mesh').text(), 'actual edited GLB');
  assert.equal(body.get('destination_path'), 'C:\\test-exports\\edited.stl');
  finish({ ok: true, json: async () => ({ status: 'completed', path: 'C:\\test-exports\\edited.stl', size_bytes: 84, duration_sec: 0.1 }) });
  await run;
  assert.equal(store.getState().exportResult.filename, 'edited.stl');
  assert.equal(invokes[0][0], 'check_file_exists');
  await store.getState().openExportedFolder();
  assert.equal(invokes[1][0], 'open_in_explorer');
});

test('failed conversion and missing disk file cannot produce a success pane', async () => {
  for (const response of [
    { ok: false, json: async () => ({ detail: 'disk full' }) },
    { ok: true, json: async () => ({ status: 'completed', path: 'C:\\missing.stl', size_bytes: 84 }) },
  ]) {
    const store = setup(async () => response, async () => false);
    await store.getState().runExport('stl', async () => new Blob(['mesh']));
    assert.equal(store.getState().exportResult, null);
    assert.ok(store.getState().exportError);
    assert.equal(store.getState().isExporting, false);
  }
});

test('slicer launch requires a real export and surfaces native failures without alerts', async () => {
  const calls = [];
  const store = setup(async () => { throw new Error('unexpected request'); }, async (...args) => { calls.push(args); throw new Error('launch denied'); });
  store.setState({ selectedSlicerId: 'test', slicers: [{ id: 'test', installed: true, path: 'C:\\slicer.exe' }] });
  await store.getState().launchSlicerWithExport();
  assert.equal(calls.length, 0);
  assert.match(store.getState().exportError, /Export the mesh/);
  store.setState({ exportResult: { path: 'C:\\real.stl' } });
  await store.getState().launchSlicerWithExport();
  assert.equal(calls[0][1].filePath, 'C:\\real.stl');
  assert.match(store.getState().exportError, /launch denied/);
});

test('no mesh never reports a fabricated file size or successful export', async () => {
  const store = setup(async () => { throw new Error('unexpected request'); });
  await store.getState().runExport('stl');
  assert.equal(store.getState().exportResult, null);
  assert.match(store.getState().exportError, /Generate or open a mesh/);
});

test('slicer export can use independent slicerUnits distinct from exportUnits', async () => {
  let body;
  const store = setup(async (url, options) => {
    body = options.body;
    return { ok: true, json: async () => ({ status: 'completed', path: 'C:\\test-exports\\edited.stl', size_bytes: 84, duration_sec: 0.1 }) };
  });
  assert.equal(store.getState().exportUnits, 'mm');
  assert.equal(store.getState().slicerUnits, 'cm');

  await store.getState().runExport('stl', async () => new Blob(['mesh']), store.getState().slicerUnits);
  assert.equal(body.get('units'), 'cm');
});

test('FBX sends the current edited blob to native export without the Python API', async () => {
  const blob = new Blob(['edited current mesh']);
  const calls = [];
  const store = setup(async () => { throw new Error('FBX must not call Python'); }, async () => true,
    async (...args) => { calls.push(args); return { status: 'completed', path: 'C:\\test-exports\\edited.fbx', size_bytes: 4096, duration_sec: 0.2 }; });
  await store.getState().runExport('fbx', async () => blob);
  assert.equal(calls[0][0], blob);
  assert.equal(calls[0][1], 'C:\\test-exports\\edited.fbx');
  assert.equal(calls[0][2], 'mm');
  assert.equal(store.getState().exportResult.format, 'FBX');
});

test('native FBX failure and cancellation cannot report success', async () => {
  const store = setup(async () => { throw new Error('unexpected fetch'); }, async () => true,
    async () => { throw new Error('FBX write denied'); });
  await store.getState().runExport('fbx', async () => new Blob(['mesh']));
  assert.equal(store.getState().exportResult, null);
  assert.match(store.getState().exportError, /FBX write denied/);
  let finish;
  const cancelled = setup(async () => { throw new Error('unexpected fetch'); }, async () => true,
    () => new Promise(resolve => { finish = resolve; }));
  const run = cancelled.getState().runExport('fbx', async () => new Blob(['mesh']));
  await new Promise(resolve => setImmediate(resolve));
  cancelled.getState().cancelExport();
  finish({ status: 'completed', path: 'C:\\saved.fbx', size_bytes: 4096 });
  await run;
  assert.equal(cancelled.getState().exportResult, null);
  assert.equal(cancelled.getState().isExporting, false);
});

