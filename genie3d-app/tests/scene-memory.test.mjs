import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as THREE from 'three';

const exports = {};
class Bitmap { closed = 0; close() { this.closed++; } }
vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/components/disposeScene.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
  { exports, require: () => THREE, ImageBitmap: Bitmap });

test('owned scene frees shared geometry, materials, textures and image bitmap once', () => {
  const root = new THREE.Group();
  const geometry = new THREE.BoxGeometry();
  const bitmap = new Bitmap();
  const texture = new THREE.Texture(bitmap);
  const secondTexture = new THREE.Texture(bitmap);
  const material = new THREE.MeshStandardMaterial({ map: texture, normalMap: secondTexture });
  let geometries = 0, materials = 0, textures = 0;
  geometry.addEventListener('dispose', () => geometries++);
  material.addEventListener('dispose', () => materials++);
  for (const item of [texture, secondTexture]) item.addEventListener('dispose', () => textures++);
  root.add(new THREE.Mesh(geometry, [material, material]), new THREE.Mesh(geometry, material));
  exports.disposeScene(root);
  assert.deepEqual([geometries, materials, textures, bitmap.closed], [1, 1, 2, 1]);
});
