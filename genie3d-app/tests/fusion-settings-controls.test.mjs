import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

test('new photos in per-image mode emit inference-only profiles', () => {
  const exports = {};
  const jsx = (type, props) => ({type, props});
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/components/FusionSettingsControls.tsx', import.meta.url), 'utf8'), {
    compilerOptions: {module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX},
  }).outputText, {exports, require: name => name === 'react/jsx-runtime' ? {jsx, jsxs: jsx} : {
    InferenceSettingsControls: 'inference', ResolutionSettingsControls: 'resolution', settingsSelectStyle: {},
    useMaterialCapabilities: () => ({ capabilities: {}, failed: false }),
    useDevStore: select => select({ experimentalTools: false }),
  }});
  let profile;
  const tree = exports.FusionSettingsControls({
    settings: {genSettings: {octree: 384, steps: 40, guidance: 6}},
    photos: [{key: 'new', name: 'new.jpg'}], applyToAll: false, overrides: {},
    setOverride(key, value) { assert.equal(key, 'new'); profile = value; },
  });
  const controls = [];
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    if (node.type === 'inference') controls.push(node);
    visit(node.props?.children);
  }
  visit(tree);
  assert.equal(controls.length, 1);
  controls[0].props.onChange('steps', 55);
  assert.deepEqual(JSON.parse(JSON.stringify(profile)), {steps: 55, guidance: 6});
});
