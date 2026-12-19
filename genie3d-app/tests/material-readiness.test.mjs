import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const exports = {};
vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/components/materialReadiness.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText, { exports });

test('weight presence and legacy available status cannot enable trained controls', () => {
  for (const value of [undefined, {}, { available: true }, { learned_backend_ready: true }, { available: true, learned_backend_ready: false }]) {
    assert.equal(exports.materialReadiness(value, false).ready, false);
  }
  assert.equal(exports.materialReadiness({ available: true, learned_backend_ready: true }, false).ready, true);
});

test('loading, failed, setup and qualified readiness are distinguishable', () => {
  assert.equal(exports.materialReadiness(undefined, false).label, 'Checking backend…');
  assert.equal(exports.materialReadiness(undefined, true).label, 'Backend status unavailable');
  assert.equal(exports.materialReadiness({}, false).label, 'Backend setup required');
  assert.equal(exports.materialReadiness({ available: true, learned_backend_ready: true }, false).label, 'Trained backend ready');
});
