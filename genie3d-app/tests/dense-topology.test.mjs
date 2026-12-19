import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as THREE from 'three';

const instances = [];
class Worker {
  constructor() { instances.push(this); }
  postMessage(data, transfers) { this.data = data; this.transfers = transfers; }
  terminate() { this.stopped = true; }
}
const exports = {};
const source = readFileSync(new URL('../src/features/sculpting/utils/topologyAsync.ts', import.meta.url), 'utf8')
  .replaceAll('import.meta.url', '"file:///fixture/"');
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
  { exports, require: () => THREE, Worker, URL, Float32Array, Uint32Array });

test('topology transfers copied geometry; renderer/export arrays stay owned', () => {
  const geometry = new THREE.BoxGeometry();
  const original = geometry.attributes.position.array.slice();
  const request = exports.topologyRequest(geometry);
  assert.notEqual(request.positions.buffer, geometry.attributes.position.array.buffer);
  assert.notEqual(request.indices.buffer, geometry.index.array.buffer);
  request.positions.fill(99);
  assert.deepEqual(geometry.attributes.position.array, original);
});

test('topology worker stops on result and suppresses late results after unmount', () => {
  let calls = 0;
  const stop = exports.validateTopologyAsync(new THREE.BoxGeometry(), () => calls++, () => assert.fail());
  const worker = instances.at(-1);
  worker.onmessage({ data: { report: {} } });
  assert.equal(calls, 1);
  assert.equal(worker.stopped, true);
  stop();
  worker.onmessage({ data: { report: {} } });
  assert.equal(calls, 1);
});

test('dense rendering policy preserves model and limits only display pixel ratio', () => {
  assert.equal(exports.denseViewportPolicy(1765912).dense, true);
  assert.equal(exports.denseViewportPolicy(1765912).pixelRatio, 1);
  assert.equal(exports.denseViewportPolicy(1000).dense, false);
});
