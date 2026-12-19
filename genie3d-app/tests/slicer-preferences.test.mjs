import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';

function setup(invoke, storage = new Map()) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL('../src/store/useProjectStore.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, { exports, console, Blob, File, URL, FormData, AbortController, crypto,
    setTimeout, clearTimeout, localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    require: name => name === 'zustand' ? { create } : { isTauri: () => true, invoke },
  });
  return exports.useProjectStore;
}
const detected = [
  { id: 'prusa_slicer', installed: true, path: 'C:\\Prusa\\prusa-slicer.exe' },
  { id: 'creality_print', installed: true, path: 'C:\\Creality Print 7.0\\CrealityPrint.exe' },
];

test('remembered slicer survives restart and rescan; unchecking removes preference', async () => {
  const storage = new Map();
  const invoke = async () => detected;
  const first = setup(invoke, storage);
  first.getState().setSelectedSlicer('creality_print');
  first.getState().setRememberSlicerChoice(true);
  const restarted = setup(invoke, storage);
  await restarted.getState().refreshSlicers();
  assert.equal(restarted.getState().selectedSlicerId, 'creality_print');
  restarted.getState().setRememberSlicerChoice(false);
  assert.equal(JSON.parse(storage.get('genie3d:slicer_preferences')).preferred, undefined);
});

test('browse persists validated custom executable and rescan sends it to native detection', async () => {
  const calls = [];
  const storage = new Map();
  const store = setup(async (command, args) => {
    calls.push([command, args]);
    return command === 'browse_slicer' ? 'D:\\Portable\\CrealityPrint.exe' : detected;
  }, storage);
  await store.getState().browseSlicer('creality_print');
  assert.equal(calls[1][1].customPaths.creality_print, 'D:\\Portable\\CrealityPrint.exe');
  assert.equal(store.getState().selectedSlicerId, 'creality_print');
  assert.equal(JSON.parse(storage.get('genie3d:slicer_preferences')).paths.creality_print, 'D:\\Portable\\CrealityPrint.exe');
});

test('rescan keeps a missing choice until installation, even when another slicer is installed', async () => {
  let installed = false;
  const store = setup(async () => [...detected, {id:'orca_slicer', installed, path:installed ? 'D:\\OrcaSlicer\\orca-slicer.exe' : null}]);
  await store.getState().refreshSlicers();
  assert.equal(store.getState().selectedSlicerId, 'prusa_slicer');
  store.getState().setSelectedSlicer('orca_slicer');
  await store.getState().refreshSlicers();
  assert.equal(store.getState().selectedSlicerId, 'orca_slicer');
  installed = true;
  await store.getState().refreshSlicers();
  assert.equal(store.getState().selectedSlicerId, 'orca_slicer');
  assert.equal(store.getState().slicers.at(-1).installed, true);
});

test('folder mismatch offers retry and only validated paths persist across restarts', async () => {
  const storage = new Map();
  let valid = false;
  const path = 'D:\\Portable\\prusa-slicer.exe';
  const invoke = async (command, args) => {
    if (command === 'browse_slicer') {
      assert.equal(args.folder, true);
      if (!valid) throw new Error('No prusa-slicer.exe in that folder');
      return path;
    }
    return [{ id: 'prusa_slicer', installed: true, path: args.customPaths.prusa_slicer }];
  };
  const store = setup(invoke, storage);
  await store.getState().browseSlicer('prusa_slicer', true);
  assert.match(store.getState().slicerError, /No prusa-slicer/);
  assert.equal(storage.size, 0);
  valid = true;
  await store.getState().browseSlicer('prusa_slicer', true);
  assert.equal(store.getState().slicerError, null);
  const reopened = setup(invoke, storage);
  await reopened.getState().refreshSlicers();
  assert.equal(reopened.getState().slicers[0].path, path);
});

test('cancelled browse and detection failure do not erase a known installation', async () => {
  let fail = false;
  const store = setup(async command => {
    if (command === 'browse_slicer') return null;
    if (fail) throw new Error('native discovery unavailable');
    return detected;
  });
  await store.getState().refreshSlicers();
  await store.getState().browseSlicer('creality_print');
  assert.equal(store.getState().slicers.length, 2);
  fail = true;
  await store.getState().refreshSlicers();
  assert.match(store.getState().slicerError, /native discovery unavailable/);
  assert.equal(store.getState().slicers.length, 2);
  assert.equal(store.getState().isDetectingSlicers, false);
});
