import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import ts from 'typescript';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import * as portability from '../src/features/surfaces/portability.ts';

function setup(invoke = async () => {}, desktop = true) {
  const exports = {};
  const source = readFileSync(new URL('../src/features/save-export/nativeFbx.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(code, { exports, console, require: name => {
    if (name === 'three') return THREE;
    if (name.endsWith('/surfaces/portability')) return portability;
    if (name.includes('GLTFLoader')) return { GLTFLoader };
    if (name.includes('disposeScene')) return { disposeScene: scene => scene.traverse(o => { if (o.isMesh) o.geometry.dispose(); }) };
    return { invoke, isTauri: () => desktop };
  } });
  return exports;
}

function fixture() {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0, 1,1,0], 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0,0, 1,0, 0,1, 1,1], 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute([0.2,0.4,0.6, 1,0,0, 0,1,0, 0,0,1], 3));
  geometry.setIndex([0,1,2, 1,3,2]);
  geometry.addGroup(0, 3, 0);
  geometry.addGroup(3, 3, 1);
  const texture = new THREE.Texture();
  texture.flipY = false;
  texture.repeat.set(2, 1);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  const mesh = new THREE.Mesh(geometry, [new THREE.MeshStandardMaterial({ color: '#89abcf', map: texture, vertexColors: true }),
    new THREE.MeshStandardMaterial({ color: '#cc5522', opacity: 0.7, transparent: true })]);
  mesh.name = 'EditedModel';
  mesh.scale.x = -2;
  const scene = new THREE.Group();
  scene.position.set(3,4,5);
  scene.add(mesh);
  return { scene, mesh };
}
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

function currentGlb() {
  const positions = Buffer.from(new Float32Array([0,0,0, 1,0,0, 0,1,0]).buffer);
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, translation: [2,3,4] }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: positions.length }], bufferViews: [{ buffer: 0, byteLength: positions.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0,0,0], max: [1,1,0] }] }));
  const padded = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 32)]);
  const bytes = Buffer.alloc(12 + 8 + padded.length + 8 + positions.length);
  bytes.writeUInt32LE(0x46546c67, 0); bytes.writeUInt32LE(2, 4); bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(padded.length, 12); bytes.writeUInt32LE(0x4e4f534a, 16); padded.copy(bytes, 20);
  bytes.writeUInt32LE(positions.length, 20 + padded.length); bytes.writeUInt32LE(0x004e4942, 24 + padded.length);
  positions.copy(bytes, 28 + padded.length);
  return new Blob([bytes]);
}

test('native bridge parses a real current GLB, forwards edited placement and propagates disk errors', async () => {
  let call;
  const api = setup(async (...args) => { call = args; throw new Error('disk full'); });
  await assert.rejects(api.exportNativeFbx(currentGlb(), 'edited.fbx', 'in', new AbortController().signal, true), /disk full/);
  assert.equal(call[0], 'export_fbx');
  assert.equal(call[1].unique, true);
  assert.equal(call[1].destination, 'edited.fbx');
  assert.equal(call[1].units, 'in');
  assert.deepEqual(Array.from(call[1].meshes[0].positions), [2,3,4, 3,3,4, 2,4,4]);
  const controller = new AbortController();
  controller.abort();
  let called = false;
  await assert.rejects(setup(async () => { called = true; }).exportNativeFbx(currentGlb(), 'cancelled.fbx', 'm', controller.signal), /abort/i);
  assert.equal(called, false);
});

test('extraction preserves grouped materials, reflected winding, normals, UVs and live geometry', () => {
  const { scene, mesh } = fixture();
  const before = Array.from(mesh.geometry.attributes.position.array);
  const result = setup().collectFbxMeshes(scene, () => png);
  assert.equal(result.length, 2);
  assert.deepEqual(Array.from(result[0].positions), [3,4,5, 1,4,5, 3,5,5]);
  assert.deepEqual(Array.from(result[0].indices), [0,2,1]);
  assert.deepEqual(Array.from(result[0].uvs), [0,1, 2,1, 0,0]);
  assert.equal(result[0].normals[2], 1);
  assert.equal(result[0].texture, png);
  assert.equal(result[0].colors.length, 12);
  assert.equal(result[0].wrapT, 1);
  assert.deepEqual(Array.from(mesh.geometry.attributes.position.array), before);
  assert.equal(mesh.geometry.attributes.normal, undefined);
});

test('empty and animated geometry fail explicitly; unindexed meshes export', () => {
  const api = setup();
  assert.throws(() => api.collectFbxMeshes(new THREE.Group()), /no visible triangles/);
  const { scene, mesh } = fixture();
  mesh.geometry.morphAttributes.position = [mesh.geometry.attributes.position.clone()];
  assert.throws(() => api.collectFbxMeshes(scene), /static meshes/);
  mesh.geometry.morphAttributes = {};
  const unindexed = new THREE.Mesh(mesh.geometry.toNonIndexed(), new THREE.MeshBasicMaterial());
  assert.equal(api.collectFbxMeshes(unindexed)[0].indices.length, 6);
});

test('desktop requirement is explicit before GLB parsing', async () => {
  await assert.rejects(setup(undefined, false).exportNativeFbx(new Blob(['bad']), 'mesh.fbx', 'm', new AbortController().signal), /desktop app/);
});

test('frontend payload → Rust binary FBX → independent FBXLoader round-trip', { timeout: 180000 }, async () => {
  const { scene, mesh } = fixture();
  mesh.geometry.computeVertexNormals();
  const payload = setup().collectFbxMeshes(scene, () => png);
  const directory = fileURLToPath(new URL('../src-tauri/target/native-fbx-test/', import.meta.url));
  mkdirSync(directory, { recursive: true });
  const input = `${directory}/input.json`;
  const output = `${directory}/output.fbx`;
  writeFileSync(input, JSON.stringify(payload));
  const cargo = process.env.CARGO || (process.platform === 'win32' ? `${process.env.USERPROFILE}/.cargo/bin/cargo.exe` : 'cargo');
  const rust = spawnSync(cargo, ['test', 'fbx_export', '--lib'], {
    cwd: fileURLToPath(new URL('../src-tauri/', import.meta.url)), encoding: 'utf8', timeout: 150000,
    env: { ...process.env, GENIE_FBX_TEST_INPUT: input, GENIE_FBX_TEST_OUTPUT: output },
  });
  assert.equal(rust.status, 0, `${rust.error || ''}\n${rust.stdout}\n${rust.stderr}`);
  const bytes = readFileSync(output);
  const images = [];
  globalThis.window = { URL: { createObjectURL(blob) { images.push(blob); return 'blob:fbx-test'; } } };
  const manager = new THREE.LoadingManager();
  let textureUrl;
  manager.addHandler(/\.png$/, { path: '', setPath(value) { this.path = value; }, load(url) { textureUrl = url; return new THREE.Texture(); } });
  let loaded;
  try { loaded = new FBXLoader(manager).parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), ''); }
  finally { delete globalThis.window; }
  const meshes = [];
  loaded.traverse(o => { if (o.isMesh) meshes.push(o); });
  assert.equal(meshes.length, 2);
  const a = meshes[0];
  // FBXLoader leaves file units intact: one meter becomes 100 centimeters.
  assert.deepEqual(Array.from(a.geometry.attributes.position.array), [300,400,500, 300,500,500, 100,400,500]);
  assert.deepEqual(Array.from(a.geometry.attributes.normal.array), [0,0,1, 0,0,1, 0,0,1]);
  assert.deepEqual(Array.from(a.geometry.attributes.uv.array), [0,1, 0,0, 2,1]);
  assert.ok(Math.abs(a.geometry.attributes.color.getX(0) - 0.2) < 1e-5);
  // DCC FBX diffuse properties are linear. Three's reader interprets these as sRGB.
  const readerColor = mesh.material[0].color.clone().convertSRGBToLinear();
  for (const channel of ['r', 'g', 'b']) assert.ok(Math.abs(a.material.color[channel] - readerColor[channel]) < 1e-5);
  assert.ok(Math.abs(meshes[1].material.opacity - 0.7) < 1e-6);
  assert.equal(textureUrl, 'blob:fbx-test');
  assert.equal(a.material.map.wrapT, THREE.ClampToEdgeWrapping);
  assert.equal(images.length, 1);
  assert.equal(Buffer.from(await images[0].arrayBuffer()).toString('base64'), png);
});
