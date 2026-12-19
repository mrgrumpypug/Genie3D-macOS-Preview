import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';

const source = readFileSync(new URL('../src/components/mediaLibraryInteractions.ts', import.meta.url), 'utf8');
const exports = {};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports });

const { mediaDragIds, nextMediaSelection, parseMediaDragIds } = exports;
const order = ['one', 'two', 'three', 'four'];

test('plain media clicks preserve selection; explicit toggle and range still select', () => {
  let result = nextMediaSelection(order, ['one', 'two'], 'three', 'one', { toggle: false, range: false });
  assert.deepEqual([...result.selectedIds], ['one', 'two']);
  assert.equal(result.anchorId, 'one');
  assert.deepEqual([...nextMediaSelection(order, [], 'three', null, {toggle: false, range: false}).selectedIds], []);
  result = nextMediaSelection(order, [], 'three', null, {toggle: true, range: false});

  result = nextMediaSelection(order, result.selectedIds, 'one', result.anchorId, { toggle: true, range: false });
  assert.deepEqual([...result.selectedIds], ['one', 'three']);
  assert.equal(result.anchorId, 'one');

  result = nextMediaSelection(order, result.selectedIds, 'three', result.anchorId, { toggle: false, range: true });
  assert.deepEqual([...result.selectedIds], ['one', 'two', 'three']);
  assert.equal(result.anchorId, 'one');

  result = nextMediaSelection(order, result.selectedIds, 'four', result.anchorId, { toggle: true, range: true });
  assert.deepEqual([...result.selectedIds], order);
});

test('development media downloads use the same-origin proxy and encode file names', () => {
  const transportSource = readFileSync(new URL('../src/store/mediaLibraryTransport.ts', import.meta.url), 'utf8');
  const transportExports = {};
  vm.runInNewContext(ts.transpileModule(transportSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports: transportExports, URL });
  assert.equal(
    transportExports.mediaLibraryFileUrl('photo #1.jpg', 'http://localhost:1420'),
    '/api-proxy/project/library/media/file?name=photo%20%231.jpg',
  );
  assert.equal(
    transportExports.mediaLibraryFileUrl('photo.jpg', 'tauri://localhost'),
    'http://127.0.0.1:8765/project/library/media/file?name=photo.jpg',
  );
});

test('dragging a selected card carries the selected group in library order', () => {
  assert.deepEqual([...mediaDragIds(order, ['three', 'one'], 'three')], ['one', 'three']);
  assert.deepEqual([...mediaDragIds(order, ['three', 'one'], 'two')], ['two']);
});

test('media drag payload parsing rejects malformed and non-string identifiers', () => {
  assert.deepEqual([...parseMediaDragIds('["one", 2, "three"]')], ['one', 'three']);
  assert.deepEqual([...parseMediaDragIds('{bad json')], []);
});

test('media cards and omnibox expose the internal drag contract and phone menu action', () => {
  const hub = readFileSync(new URL('../src/components/Shell/ProjectHubContent.tsx', import.meta.url), 'utf8');
  const dropZone = readFileSync(new URL('../src/components/DropZone.tsx', import.meta.url), 'utf8');
  assert.match(hub, /data-allow-drag="true"/);
  assert.match(hub, /setData\(MEDIA_LIBRARY_DRAG_TYPE/);
  assert.match(dropZone, /onDropCapture=\{handleMediaLibraryDrop\}/);
  assert.match(dropZone, /label: 'Send from phone'/);
  assert.match(dropZone, /phonePanelRef\.current\?\.open\(\)/);
});

test('library and document hover accept copy-only drags, reject busy intake, and leave file drags alone', () => {
  const dropZone = readFileSync(new URL('../src/components/DropZone.tsx', import.meta.url), 'utf8');
  const handler = dropZone.match(/const handleLibraryDragOver = ([\s\S]*?);\r?\n\s*\r?\n/)[1];
  const compiled = ts.transpileModule(`exports.hover = ${handler};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const dragType of [exports.MEDIA_LIBRARY_DRAG_TYPE, 'application/x-genie3d-document']) for (const busy of [false, true]) {
    let active;
    const handlers = {};
    vm.runInNewContext(compiled, {
      exports: handlers, MEDIA_LIBRARY_DRAG_TYPE: exports.MEDIA_LIBRARY_DRAG_TYPE,
      DOCUMENT_DRAG_TYPE: 'application/x-genie3d-document',
      isGeneratingConcept: busy, setIsLibraryDragActive: value => { active = value; },
    });
    let prevented = false;
    let stopped = false;
    const event = {
      dataTransfer: { types: [dragType], dropEffect: 'none' },
      preventDefault() { prevented = true; }, stopPropagation() { stopped = true; },
    };
    handlers.hover(event);
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(event.dataTransfer.dropEffect, busy ? 'none' : 'copy');
    assert.equal(active, !busy);
    prevented = false;
    event.dataTransfer.types = ['Files'];
    handlers.hover(event);
    assert.equal(prevented, false);
  }
});

test('drag hover resets on cancellation/end/new interaction and removes every listener on disposal', () => {
  const listeners = new Map();
  const target = {
    addEventListener(name, fn, capture) { assert.equal(capture, true); listeners.set(name, fn); },
    removeEventListener(name, fn, capture) { assert.equal(capture, true); assert.equal(listeners.get(name), fn); listeners.delete(name); },
  };
  let active = true;
  const dispose = exports.listenForMediaDragReset(target, () => { active = false; });
  for (const name of ['dragend', 'drop', 'blur', 'pointerdown', 'pointerup', 'pointercancel']) {
    active = true;
    listeners.get(name)({});
    assert.equal(active, false, name);
  }
  active = true;
  listeners.get('keydown')({key: 'a'});
  assert.equal(active, true);
  listeners.get('keydown')({key: 'Escape'});
  assert.equal(active, false);
  dispose();
  assert.equal(listeners.size, 0);
});

test('Clear publishes a reset even for already-empty selections and cancels stuck drag feedback', () => {
  const compiled = ts.transpileModule(readFileSync(new URL('../src/store/useMediaLibraryStore.ts', import.meta.url), 'utf8'), {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
  }).outputText;
  const module = {};
  vm.runInNewContext(compiled, {exports: module, require: name => name === 'zustand'
    ? {create} : {mediaLibraryApiBase: () => '/test-api', mediaLibraryFileUrl: () => ''}});
  const store = module.useMediaLibraryStore;
  let active = true;
  const unsubscribe = store.subscribe((state, previous) => {
    if (state.selectionResetVersion !== previous.selectionResetVersion) active = false;
  });
  store.setState({selectedIds: ['one']});
  store.getState().clearSelection();
  assert.equal(store.getState().selectedIds.length, 0);
  assert.equal(active, false);
  assert.equal(store.getState().selectionResetVersion, 1);
  active = true;
  store.getState().clearSelection();
  assert.equal(active, false);
  assert.equal(store.getState().selectionResetVersion, 2);
  unsubscribe();
});
