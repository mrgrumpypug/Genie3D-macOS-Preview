import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as THREE from 'three';

function loadSettings(initial, saved = {}) {
  const source = readFileSync(new URL('../src/components/useGenerationSettings.ts', import.meta.url), 'utf8')
    .replace(/^import .*$/m, '');
  const effects = [];
  const exports = {};
  const sandbox = {
    exports,
    require: () => ({ useDevStore: selector => selector({ legacyGeneration: false }) }),
    useState: initializer => [typeof initializer === 'function' ? initializer() : initializer, () => {}],
    useEffect: fn => effects.push(fn),
    useCallback: fn => fn,
    localStorage: {
      getItem: key => saved[key] ?? null,
      setItem: (key, value) => { saved[key] = value; },
      removeItem: key => { delete saved[key]; },
    },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, sandbox);
  const result = exports.useGenerationSettings(initial);
  effects[0]();
  return JSON.parse(JSON.stringify(exports.generationParameters(result)));
}

test('Advanced PBR and Semantic Materials are independent, opt-in, and persisted when rememberSettings is enabled', () => {
  const defaults = loadSettings(undefined);
  assert.equal(defaults.advanced_pbr, false);
  assert.equal(defaults.semantic_materials, false);

  const onlyPbr = loadSettings(undefined, { rememberSettings: 'true', advancedPbr: 'true' });
  assert.equal(onlyPbr.advanced_pbr, true);
  assert.equal(onlyPbr.semantic_materials, false);

  const onlySemantic = loadSettings(undefined, { rememberSettings: 'true', semanticMaterials: 'true' });
  assert.equal(onlySemantic.advanced_pbr, false);
  assert.equal(onlySemantic.semantic_materials, true);

  const bothInitial = loadSettings({
    steps: 40,
    guidance: 6.0,
    octree_res: 256,
    generate_texture: true,
    advanced_pbr: true,
    semantic_materials: true,
  });
  assert.equal(bothInitial.advanced_pbr, true);
  assert.equal(bothInitial.semantic_materials, true);
});

test('GenerationSettingsControls expose material labels and experimental status', () => {
  const controlsSource = readFileSync(new URL('../src/components/GenerationSettingsControls.tsx', import.meta.url), 'utf8');
  assert.match(controlsSource, /aria-label="Advanced PBR"/);
  const fusionSource = readFileSync(new URL('../src/components/FusionSettingsControls.tsx', import.meta.url), 'utf8');
  for (const source of [controlsSource, fusionSource]) assert.match(source, /<SemanticMaterialsToggle/);
  const semanticSource = readFileSync(new URL('../src/components/SemanticMaterialsToggle.tsx', import.meta.url), 'utf8');
  assert.match(semanticSource, /label="Semantic Materials"/);
  assert.match(semanticSource, /experimental/);
});

test('nativeFbx preserves semantic material slot names, roughness, and metalness across multi-slot scenes', () => {
  const portabilityExports = {};
  const portabilitySource = readFileSync(new URL('../src/features/surfaces/portability.ts', import.meta.url), 'utf8');
  vm.runInNewContext(
    ts.transpileModule(portabilitySource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports: portabilityExports },
  );
  const exports = {};
  const source = readFileSync(new URL('../src/features/save-export/nativeFbx.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(code, {
    exports,
    console,
    require: name => {
      if (name === 'three') return THREE;
      if (name.endsWith('portability')) return portabilityExports;
      return {};
    },
  });

  const scene = new THREE.Group();
  const geomA = new THREE.BufferGeometry();
  geomA.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  const matBody = new THREE.MeshStandardMaterial({ color: '#d71c26', roughness: 0.2, metalness: 0.8 });
  matBody.name = 'Mat_Painted_Metal';
  const meshBody = new THREE.Mesh(geomA, matBody);
  meshBody.name = 'Mat_Painted_Metal';

  const geomB = new THREE.BufferGeometry();
  geomB.setAttribute('position', new THREE.Float32BufferAttribute([0, 1, 0, 1, 1, 0, 0, 2, 0], 3));
  const matGlass = new THREE.MeshStandardMaterial({ color: '#7da5c3', roughness: 0.04, metalness: 0.0, opacity: 0.45, transparent: true });
  matGlass.name = 'Mat_Glass';
  const meshGlass = new THREE.Mesh(geomB, matGlass);
  meshGlass.name = 'Mat_Glass';

  scene.add(meshBody, meshGlass);
  const fbxMeshes = exports.collectFbxMeshes(scene);
  assert.equal(fbxMeshes.length, 2);
  assert.equal(fbxMeshes[0].materialName, 'Mat_Painted_Metal');
  assert.equal(fbxMeshes[0].roughness, 0.2);
  assert.equal(fbxMeshes[0].metalness, 0.8);
  assert.equal(fbxMeshes[1].materialName, 'Mat_Glass');
  assert.equal(fbxMeshes[1].roughness, 0.04);
  assert.equal(fbxMeshes[1].metalness, 0.0);
});

test('materialClient exports semantic material presets and recognizes topology stages', () => {
  const clientExports = {};
  const clientSource = readFileSync(new URL('../src/features/materials/materialClient.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(clientSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, { exports: clientExports, console, DOMException, URL, FormData, fetch });

  const presets = JSON.parse(JSON.stringify(clientExports.SEMANTIC_MATERIAL_PRESETS));
  assert.ok(Array.isArray(presets));
  const byId = Object.fromEntries(presets.map(preset => [preset.id, preset]));
  for (const id of ['fur', 'metal', 'painted_metal', 'plastic', 'glass', 'rubber', 'wood', 'fabric', 'skin']) {
    assert.ok(byId[id], `missing semantic preset ${id}`);
  }
  assert.deepEqual(byId.fur, { id: 'fur', label: 'Fur', roughness: 0.86, metallic: 0.0, opacity: 1.0, relief: 0.65 });
  assert.deepEqual(byId.metal, { id: 'metal', label: 'Metal', roughness: 0.20, metallic: 0.90, opacity: 1.0, relief: 0.0 });
  assert.deepEqual(byId.painted_metal, { id: 'painted_metal', label: 'Painted Metal', roughness: 0.20, metallic: 0.80, opacity: 1.0, relief: 0.0 });
  assert.deepEqual(byId.plastic, { id: 'plastic', label: 'Plastic', roughness: 0.42, metallic: 0.0, opacity: 1.0, relief: 0.0 });
  assert.deepEqual(byId.glass, { id: 'glass', label: 'Glass', roughness: 0.04, metallic: 0.0, opacity: 0.38, relief: 0.0 });

  assert.equal(clientExports.materialStage('[Materials] Classifying semantic materials'), 'Classifying semantic materials…');
  assert.equal(clientExports.materialStage('[Materials] Rebuilding 3D material topology'), 'Rebuilding 3D material topology…');
});

test('MaterialEditor and SettingsTipPopup expose semantic presets, rebuild_topology, and Surface relief', () => {
  const clientSource = readFileSync(new URL('../src/features/materials/materialClient.ts', import.meta.url), 'utf8');
  const editorSource = readFileSync(new URL('../src/features/materials/MaterialEditor.tsx', import.meta.url), 'utf8');
  const tipSource = readFileSync(new URL('../src/components/SettingsTipPopup.tsx', import.meta.url), 'utf8');

  for (const id of ['fur', 'metal', 'painted_metal', 'plastic', 'glass']) {
    assert.match(clientSource, new RegExp(`['"]${id}['"]`));
  }
  assert.match(editorSource, /SEMANTIC_MATERIAL_PRESETS/);
  assert.match(editorSource, /aria-label="Material preset"/);
  assert.match(editorSource, /aria-label="Surface relief"/);
  assert.match(editorSource, /rebuild_topology/);
  assert.match(editorSource, /Rebuild 3D topology/);
  assert.match(editorSource, /Clean reference color/);

  assert.match(tipSource, /'semantic-materials'/);
  assert.match(tipSource, /fur, metal, plastic and glass/i);
  assert.match(tipSource, /3D material topology/i);
});
