import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function api(fetch) {
  const exports = {};
  const source = ts.transpileModule(readFileSync(new URL('../src/features/batch/batchApi.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(source, { exports, fetch, FormData, Error, JSON, Number });
  return exports;
}

test('prompt lists and repetitions expand definitions without losing prompt punctuation', () => {
  const { parseBatchPrompts } = api();
  const rows = parseBatchPrompts(' A robot\r\n3 | A compass, brass\n\nA box | with a lid', 2);
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), [
    { prompt: 'A robot', count: 2 }, { prompt: 'A compass, brass', count: 3 }, { prompt: 'A box | with a lid', count: 2 },
  ]);
  assert.throws(() => parseBatchPrompts('0 | invalid'), /1–10,000/);
  assert.throws(() => parseBatchPrompts('3 | '), /nonempty/);
  assert.throws(() => parseBatchPrompts(Array(11).fill('10000 | model').join('\n')), /100,000/);
});

test('large image intake sends a single undecoded file at a time and reports rejected files', async () => {
  let active = 0, peak = 0, count = 0;
  const calls = [];
  const { uploadBatchImages } = api(async (url, options) => {
    active++; peak = Math.max(peak, active);
    calls.push([url, options.body.get('image').name]);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--; count++;
    return { ok: count !== 2, json: async () => count === 2 ? { detail: 'Invalid image' } : { id: String(count) } };
  });
  const files = ['one.png', 'bad.png', 'three.png'].map(name => new File(['test'], name));
  const progress = [];
  const result = await uploadBatchImages('batch', files, n => progress.push(n), new AbortController().signal);
  assert.equal(peak, 1);
  assert.equal(result.accepted, 2);
  assert.match(result.rejected[0], /bad.png: Invalid image/);
  assert.deepEqual(progress, [1, 2, 3]);
  assert.equal(calls[2][1], 'three.png');
});

test('closing intake aborts remaining uploads and preserves already submitted items', async () => {
  const controller = new AbortController();
  let count = 0;
  const { uploadBatchImages } = api(async () => {
    count++; controller.abort(); return { ok: true, json: async () => ({ id: 'one' }) };
  });
  await assert.rejects(uploadBatchImages('batch', [new File(['1'], 'one.png'), new File(['2'], 'two.png')], () => {}, controller.signal));
  assert.equal(count, 1);
});

test('child project path points to a normal saved project inside its group folder', () => {
  const { childProjectPath } = api();
  assert.equal(childProjectPath({ path: 'C:\\Projects\\Groups\\id\\group.genie3d-group.json' }, { result: { project: 'items/one/attempt-0001/project.genie3d' } }), 'C:\\Projects\\Groups\\id/items/one/attempt-0001/project.genie3d');
  assert.throws(() => childProjectPath({}, {}), /not ready/);
});
