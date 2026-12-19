import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function settings(initial, saved = {}, photo = true) {
  const source = readFileSync(new URL('../src/components/useGenerationSettings.ts', import.meta.url), 'utf8')
    .replace(/^import .*$/m, '');
  const effects = [];
  const exports = {};
  const sandbox = { exports,
    require: () => ({ useDevStore: selector => selector({ legacyGeneration: false }) }),
    useState: initializer => [typeof initializer === 'function' ? initializer() : initializer, () => {}],
    useEffect: fn => effects.push(fn), useCallback: fn => fn,
    localStorage: { getItem: key => saved[key] ?? null, setItem: (key, value) => { saved[key] = value; }, removeItem: key => { delete saved[key]; } },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, sandbox);
  const result = exports.useGenerationSettings(initial, photo ? exports.PHOTO_SETTINGS : undefined);
  effects[0](); // Geometry persistence; no hardware request.
  return JSON.parse(JSON.stringify(exports.generationParameters(result)));
}

test('new photo jobs use the recovered profile without inheriting single-image preferences', () => {
  const saved = { 'genie3d.geometry-settings.v1': JSON.stringify({ steps: 50, guidance: 7, octree: 512 }) };
  const parameters = settings(undefined, saved);
  assert.deepEqual([parameters.steps, parameters.guidance, parameters.octree_res], [40, 6, 256]);
  assert.equal(JSON.parse(saved['genie3d.geometry-settings.v1']).octree, 512);
  assert.equal(JSON.parse(saved['genie3d.photo-geometry-settings.v1']).octree, 256);
});
test('photo preferences and reopened project settings remain deliberate overrides', () => {
  const saved = { 'genie3d.photo-geometry-settings.v1': JSON.stringify({ steps: 30, guidance: 5.5, octree: 128 }) };
  assert.equal(settings(undefined, saved).octree_res, 128);
  const initial = { steps: 45, guidance: 6.5, octree_res: 384, generate_texture: true };
  assert.equal(settings(initial, saved).octree_res, 384);
  assert.equal(settings(initial, saved).generate_texture, true);
  assert.equal(settings(undefined, {}, false).octree_res, 384);
});

test('CADFit is opt-in, remembered deliberately and restored from job settings', () => {
  assert.equal(settings(undefined).cadfit, false);
  assert.equal(settings(undefined, { cadfit: 'true' }).cadfit, false);
  assert.equal(settings(undefined, { rememberSettings: 'true', cadfit: 'true' }).cadfit, true);
  const initial = { steps: 40, guidance: 6, octree_res: 256, generate_texture: true, cadfit: true };
  assert.equal(settings(initial).cadfit, true);
});
