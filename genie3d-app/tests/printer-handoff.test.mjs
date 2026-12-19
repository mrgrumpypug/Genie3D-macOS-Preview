import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';

function setup({ fail, during } = {}) {
  const calls = [];
  const files = [];
  const controller = new AbortController();
  const native = {
    isTauri: () => true,
    invoke: async (name, args) => {
      calls.push({ name, ...args });
      if (name === 'check_file_exists') return fail !== 'missing';
      if (name !== 'launch_slicer') throw Error('Unexpected native call');
      if (fail === 'launch') throw Error('Launch failed');
    },
  };
  async function fetch(url, { body }) {
    assert.equal(url, 'http://127.0.0.1:8765/export/upload');
    files.push(body);
    during?.(controller, project.useProjectStore);
    return { ok: fail !== 'export', json: async () => ({ status: 'completed', size_bytes: 64,
      path: body.get('destination_path'), detail: 'Conversion failed' }) };
  }
  function load(path) {
    const exports = {};
    const code = ts.transpileModule(readFileSync(new URL('../src/' + path + '.ts', import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    vm.runInNewContext(code, { exports, Blob, FormData, File, URL, crypto, AbortController, fetch, console,
      require: name => name === 'zustand' ? { create } : name.endsWith('/useProjectStore') ? project : native });
    return exports;
  }
  const project = load('store/useProjectStore');
  const store = project.useProjectStore;
  const { printerRoutes, preparePrinterCopy } = load('features/save-export/printerHandoff');
  store.setState({
    activeMeshBlobSupplier: async () => new Blob(['edited mesh']),
    exportFilename: 'original.stl', exportLocation: 'C:\\Export copies', applyTransforms: false,
    slicers: store.getState().slicers.map(s => ({ ...s, installed: true, path: 'C:\\Apps\\' + s.id + '.exe' })),
  });
  const send = id => preparePrinterCopy(printerRoutes.find(r => r.id === id), controller.signal);
  return { send, files, calls, store };
}

for (const [id, format] of Object.entries({
  bambu_studio: '3mf', creality_print: 'stl', orca_slicer: '3mf', prusa_slicer: '3mf',
})) test('current mesh to ' + id, async () => {
  const { send, files, calls, store } = setup();
  const path = await send(id);
  assert.match(path, /^C:\\Export copies\\Genie-print-[\da-f-]+\.(stl|3mf)$/);
  assert.equal(path.endsWith('.' + format), true);
  assert.equal(await files[0].get('mesh').text(), 'edited mesh');
  assert.deepEqual(['format', 'units', 'apply_transforms', 'auto_level'].map(k => files[0].get(k)),
    [format, 'mm', 'true', 'true']);
  assert.deepEqual(calls, [{ name: 'check_file_exists', path },
    { name: 'launch_slicer', executablePath: 'C:\\Apps\\' + id + '.exe', filePath: path }]);
  assert.equal(store.getState().exportFilename, 'original.stl');
  assert.equal(store.getState().applyTransforms, false);
  assert.notEqual(await send(id), path);
});

for (const fail of ['export', 'missing', 'launch']) test('surface failure at ' + fail, async () => {
  const { send, calls } = setup({ fail });
  await assert.rejects(send('bambu_studio'), /Conversion failed|not be found|Launch failed/);
  assert.equal(calls.filter(c => c.name === 'launch_slicer').length, fail === 'launch' ? 1 : 0);
});

test('cancellation and changed model prevent launch', async () => {
  const aborted = setup({ during: c => c.abort() });
  assert.equal(await aborted.send('creality_print'), undefined);
  assert.equal(aborted.calls.length, 0);
  const changed = setup({ during: (_, store) => store.setState({ activeMeshId: 'new' }) });
  await assert.rejects(changed.send('prusa_slicer'), /model changed/);
  assert.equal(changed.calls.some(c => c.name === 'launch_slicer'), false);
});

test('missing slicer cannot silently fall back to another', async () => {
  const { store, send, files, calls } = setup();
  store.setState({ slicers: store.getState().slicers.filter(s => s.id !== 'bambu_studio') });
  await assert.rejects(send('bambu_studio'), /Locate/);
  assert.equal(files.length + calls.length, 0);
});

test('cancelling print leaves an overlapping document export intact', async () => {
  let documentExport;
  const { send, store, calls } = setup({ during(controller, project) {
    if (documentExport) return;
    documentExport = project.getState().runExport('obj');
    controller.abort();
  } });
  assert.equal(await send('creality_print'), undefined);
  await documentExport;
  assert.equal(store.getState().exportResult?.format, 'OBJ');
  assert.equal(calls.some(c => c.name === 'launch_slicer'), false);
});
