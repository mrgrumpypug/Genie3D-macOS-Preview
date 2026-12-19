import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import * as jsx from 'react/jsx-runtime';
import * as THREE from 'three';
import ts from 'typescript';

const source = name => readFileSync(new URL('../src/components/' + name, import.meta.url), 'utf8');
function compile(text) {
  const { outputText } = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: false },
  });
  const script = new vm.Script(outputText);
  return imports => {
    const exports = {};
    script.runInNewContext({ exports, require: id => imports[id] ?? {} });
    return exports;
  };
}

const appearance = compile(source('modelAppearance.ts'))({ three: THREE });
const viewport = source('Viewport3D.tsx');
const loadViewport = compile(viewport + '\nexport { Model };');

// Render the actual Model JSX with an already loaded scene. Capture the hooks
// separately so a frame callback cannot stand in for a display-change effect.
function renderModel(props = {}, fluid = false) {
  const scene = new THREE.Group();
  const material = new THREE.MeshStandardMaterial({ color: '#3287fb', roughness: .27, metalness: .7 });
  material.normalMap = new THREE.Texture();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
  scene.add(mesh);
  const frames = [], effects = [];
  let redraws = 0;
  const get = () => ({ invalidate: () => redraws++ });
  const { Model } = loadViewport({
    react: {
      default: { ...React, useImperativeHandle() {} },
      useRef: current => ({ current }),
      useCallback: fn => fn,
      useState: initial => [typeof initial === 'function' ? initial() : initial ?? scene, () => {}],
      useEffect: (run, deps) => effects.push({ run, deps }),
    },
    'react/jsx-runtime': jsx,
    three: THREE,
    '@react-three/fiber': { useThree: () => ({ get }), useFrame: fn => frames.push(fn) },
    '../features/sculpting/core/SceneHistory': { SceneHistory: class {} },
    '../store/useDevStore': { useDevStore: select => select({ fluidEraser: fluid, activeMethod: 'manifold-csg' }) },
    './modelAppearance': appearance,
  });
  const tree = Model.render({ sculptMode: 'none', selectionTool: null, showTexture: true, wireframe: false, ...props }, null);
  const primitive = React.Children.toArray(tree.props.children).find(child => child.type === 'primitive');
  return { scene, mesh, material, handlers: primitive.props, frames, effects, redraws: () => redraws };
}

test('dense meshes only register direct picking for a legacy brush or material paint', () => {
  for (const [mode, fluid, expected] of [
    ['none', false, false], ['clay', false, true], ['smooth', false, true],
    ['delete', false, true], ['delete', true, false],
  ]) {
    const { handlers } = renderModel({ sculptMode: mode }, fluid);
    for (const name of ['onPointerDown', 'onPointerMove']) {
      assert.equal(typeof handlers[name], expected ? 'function' : 'undefined', mode + ' ' + name);
    }
  }
  const hits = [];
  const { mesh, handlers } = renderModel({ onMaterialPaint: hit => hits.push(hit) });
  const event = { button: 0, buttons: 1, stopPropagation() {},
    intersections: [{ faceIndex: 2, object: mesh, point: new THREE.Vector3() }] };
  handlers.onPointerDown(event);
  handlers.onPointerMove(event);
  handlers.onPointerMove({ ...event, buttons: 0 });
  assert.deepEqual(hits.map(hit => hit.face), [2, 2]);
  assert.match(viewport, /const sculptBrushActive = modelingSession\.activeTool === 'sculpt' && !materialSource/);
  assert.match(viewport, /<SculptBrushController\b[\s\S]*?enabled=\{sculptBrushActive\}/);
});

test('display changes synchronize materials and invalidate once, never during idle frames', () => {
  const { scene, material, frames, effects, redraws } = renderModel({
    showTexture: false, wireframe: true, materialPreset: 'gloss', tintHex: '#aa4400',
  });
  const effect = effects.find(({ deps }) => deps?.includes(scene));
  assert.ok(effect, 'expected a display effect for the loaded scene');
  for (const value of [false, true, 'gloss', '#aa4400']) assert.ok(effect.deps.includes(value));
  let visits = 0;
  const traverse = scene.traverse.bind(scene);
  scene.traverse = fn => { visits++; traverse(fn); };
  effect.run();
  assert.equal(redraws(), 1);
  assert.equal(material.normalMap, null);
  assert.equal(material.wireframe, true);
  assert.equal(material.color.getHexString(), 'aa4400');
  assert.equal(material.roughness, .16);
  for (let i = 0; i < 10; i++) frames.forEach(frame => frame({}, 1 / 60));
  assert.equal(visits, 1);
  assert.equal(redraws(), 1);
});

test('PBR-only meshes retain their finish across texture toggles, presets and export', () => {
  const preview = new appearance.ViewportMaterials();
  const material = new THREE.MeshStandardMaterial({ color: '#3287fb', roughness: .27, metalness: .7 });
  const normal = material.normalMap = new THREE.Texture();
  const root = new THREE.Mesh(new THREE.BoxGeometry(), [material, material]);
  assert.ok(appearance.hasModelAppearance(root));
  preview.sync(root, true, false, 'original', null);
  assert.equal(material.color.getHexString(), '3287fb');
  const version = material.version;
  preview.sync(root, false, true, 'original', null);
  assert.equal(material.normalMap, null);
  assert.equal(material.version, version + 1, 'a shared material should update once');
  preview.sync(root, true, true, 'clay', '#ff0000');
  assert.equal(material.normalMap, null);
  assert.equal(material.color.getHexString(), 'ff0000');
  const copy = preview.cloneForExport(material);
  assert.equal(copy.normalMap, normal);
  assert.equal(copy.wireframe, false);
  assert.equal(copy.color.getHexString(), '3287fb');
  assert.equal(material.normalMap, null, 'export does not mutate the preview');
  preview.sync(root, true, false, 'matte', null);
  assert.equal(material.roughness, .92);
  preview.sync(root, true, false, 'original', null);
  assert.equal(material.normalMap, normal);
  assert.equal(material.roughness, .27);
  assert.equal(material.metalness, .7);
  assert.equal(material.color.getHexString(), '3287fb');
  preview.sync(root, false, false, 'original', null);
  preview.restoreMaps(material);
  assert.equal(material.normalMap, normal, 'hidden maps must still be disposed with the scene');
});

test('turning textures back on restores mapped, vertex-colored and unlit materials together', () => {
  const preview = new appearance.ViewportMaterials();
  const texture = new THREE.Texture();
  const pbr = new THREE.MeshStandardMaterial({
    map: texture, metalnessMap: texture, roughnessMap: texture, vertexColors: true,
    transparent: true, opacity: .4, depthWrite: false, emissive: '#990000',
  });
  const unlit = new THREE.MeshBasicMaterial({ color: '#338899', map: texture });
  const root = new THREE.Mesh(new THREE.BoxGeometry(), [pbr, unlit]);
  preview.sync(root, false, false, 'original', null);
  for (const map of [pbr.map, pbr.metalnessMap, pbr.roughnessMap, unlit.map]) assert.equal(map, null);
  assert.equal(pbr.vertexColors, false);
  preview.sync(root, true, false, 'original', null);
  for (const map of [pbr.map, pbr.metalnessMap, pbr.roughnessMap, unlit.map]) assert.equal(map, texture);
  assert.equal(pbr.vertexColors, true);
  assert.equal(pbr.opacity, .4);
  assert.equal(pbr.transparent, true);
  assert.equal(pbr.depthWrite, false);
  assert.equal(pbr.emissive.getHexString(), '990000');
  assert.equal(unlit.color.getHexString(), '338899');
});
