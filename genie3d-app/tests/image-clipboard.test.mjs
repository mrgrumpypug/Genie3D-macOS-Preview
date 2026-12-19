import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
function clipboard(globals = {}) {
  const exports = {};
  vm.runInNewContext(compile('../src/components/imageClipboard.ts'), { exports, ...globals });
  return exports;
}
test('PNG copying retains original bytes and starts the clipboard write during the gesture', async () => {
  const image = new Blob(['original-png'], { type: 'image/png' });
  let received, calls = 0;
  const api = clipboard({ ClipboardItem: class { constructor(data) { this.data = data; } }, navigator: { clipboard: {
    write: async items => { calls++; received = await items[0].data['image/png']; },
  } } });
  const pending = api.copyImageToClipboard(async () => image);
  assert.equal(calls, 1); await pending; assert.equal(received, image);
});
test('JPEG conversion releases owned bitmap and canvas on success and encoding failure', async () => {
  for (const fail of [false, true]) {
    let closed = 0;
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {} }), toBlob: callback => callback(fail ? null : new Blob(['png'], { type: 'image/png' })) };
    const api = clipboard({ createImageBitmap: async () => ({ width: 200, height: 100, close: () => closed++ }), document: { createElement: () => canvas } });
    const conversion = api.fileToPngBlob(new Blob(['jpeg'], { type: 'image/jpeg' }));
    if (fail) await assert.rejects(conversion, /encode/); else assert.equal((await conversion).type, 'image/png');
    assert.equal(closed, 1); assert.equal(canvas.width, 0); assert.equal(canvas.height, 0);
  }
});
test('unavailable clipboard rejects clearly rather than copying a filename', async () => {
  await assert.rejects(clipboard({ navigator: {} }).copyImageToClipboard(async () => new Blob()), /unavailable/);
});
test('document drag sources resolve only live registered image references', async () => {
  let tabs = [], reads = 0;
  const module = {};
  vm.runInNewContext(compile('../src/features/documents/registry.tsx'), {
    exports: module, Blob, File,
    require: id => id === 'react' ? { lazy: fn => fn } : id === './store' ? { useDocumentDock: { getState: () => ({ tabs }) } } : {},
    fetch: async url => { assert.equal(url, '/trusted-image'); reads++; return { ok: true, blob: async () => new Blob(['png'], { type: 'image/png' }) }; },
  });
  module.registerDocumentProvider('fixture', { resolve: () => ({ url: '/trusted-image' }), Viewer: () => null });
  await assert.rejects(module.documentImageFile('untrusted-url'), /no longer available/); assert.equal(reads, 0);
  tabs = [{ id: 'image', type: 'image', label: 'Front', source: { provider: 'fixture' } }];
  const file = await module.documentImageFile('image'); assert.equal(file.name, 'Front.png'); assert.equal(file.type, 'image/png'); assert.equal(await file.text(), 'png');
  tabs = [{ id: 'model', type: 'model' }]; await assert.rejects(module.documentImageFile('model'), /no longer available/); assert.equal(reads, 1);
});
