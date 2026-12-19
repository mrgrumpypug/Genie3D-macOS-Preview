import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const exports = {};
vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/components/modelMenuProtocol.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports });

test('native menu receipts reject stale sessions and repeated action IDs', () => {
  const accept = exports.actionGate('current');
  const receipt = { session: 'current', actionId: 'selection-1', caller: 'view-host', action: { type: 'view', panel: 'view', id: 'front' } };
  assert.equal(accept({ ...receipt, session: 'old' }), false);
  assert.equal(accept(receipt), true);
  assert.equal(accept(receipt), false);
  assert.equal(accept({ ...receipt, actionId: 'selection-2' }), true);
});

test('a new menu session has its own receipt lifetime', () => {
  assert.equal(exports.actionGate('a')({ session: 'a', actionId: '1' }), true);
  assert.equal(exports.actionGate('b')({ session: 'a', actionId: '1' }), false);
  assert.equal(exports.actionGate('b')({ session: 'b', actionId: '1' }), true);
});

test('owner startup stays ordered across delayed and failed begins', async () => {
  const start = exports.serialMenuStarts();
  const observed = [];
  let release;
  const first = start(() => new Promise(resolve => { observed.push('old'); release = resolve; }));
  const second = start(async () => { observed.push('new'); throw Error('creation failed'); });
  const failed = assert.rejects(second, /creation failed/);
  const third = start(async () => { observed.push('reopen'); return true; });
  await Promise.resolve();
  assert.deepEqual(observed, ['old']);
  release(false);
  assert.equal(await first, false);
  await failed;
  assert.equal(await third, true);
  assert.deepEqual(observed, ['old', 'new', 'reopen']);
});
