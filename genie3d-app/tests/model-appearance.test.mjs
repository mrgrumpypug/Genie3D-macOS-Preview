import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as THREE from 'three';
const exports={};
vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/components/modelAppearance.ts',import.meta.url),'utf8'),
  {compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,{exports,require:()=>THREE});
test('loaded texture maps and semantic slots enable appearance independently of job metadata',()=>{
  const material=new THREE.MeshStandardMaterial();
  const root=new THREE.Group();root.add(new THREE.Mesh(new THREE.BoxGeometry(),material));
  assert.equal(exports.hasModelAppearance(root),false);
  material.map=new THREE.Texture();assert.equal(exports.hasModelAppearance(root),true);
  material.map=null;material.name='Mat_Fabric';assert.equal(exports.hasModelAppearance(root),true);
});
test('vertex-colored geometry enables appearance; empty plain scene does not',()=>{
  const root=new THREE.Group();assert.equal(exports.hasModelAppearance(root),false);
  const geometry=new THREE.BoxGeometry();geometry.setAttribute('color',new THREE.Float32BufferAttribute(
    new Float32Array(geometry.attributes.position.count*3).fill(.2),3));
  root.add(new THREE.Mesh(geometry,new THREE.MeshStandardMaterial({vertexColors:true})));
  assert.equal(exports.hasModelAppearance(root),true);
});
