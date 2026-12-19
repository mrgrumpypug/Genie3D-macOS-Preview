import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function loadRequestHelper() {
  const exports = {};
  const source = readFileSync(new URL('../src/components/referenceGenerationRequest.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  } });
  vm.runInNewContext(outputText, { exports, FormData, fetch: () => {}, setTimeout, Error, String });
  return exports.postReferenceGeneration;
}

test('transport failure waits for health and retries the same request once', async () => {
  const request = loadRequestHelper();
  const calls = [];
  const recovered = { ok: true, marker: 'generated' };
  const responses = [
    new TypeError('Failed to fetch'),
    { ok: false },
    { ok: true },
    recovered,
  ];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const body = new FormData();
  body.append('seed', '123');
  const sleeps = [];
  const result = await request('http://api', body, {
    fetchImpl,
    sleep: async milliseconds => sleeps.push(milliseconds),
    healthAttempts: 3,
    healthIntervalMs: 10,
  });
  assert.equal(result, recovered);
  assert.deepEqual(calls.map(call => call.url), [
    'http://api/text2image',
    'http://api/health',
    'http://api/health',
    'http://api/text2image',
  ]);
  assert.equal(calls[0].options.body, body);
  assert.equal(calls[3].options.body, body);
  assert.deepEqual(sleeps, [10]);
});

test('HTTP preflight errors are returned without retry', async () => {
  const request = loadRequestHelper();
  let calls = 0;
  const response = { ok: false, status: 500 };
  const result = await request('http://api', new FormData(), {
    fetchImpl: async () => { calls += 1; return response; },
  });
  assert.equal(result, response);
  assert.equal(calls, 1);
});

test('unavailable backend reports a bounded recovery error', async () => {
  const request = loadRequestHelper();
  let calls = 0;
  await assert.rejects(
    request('http://api', new FormData(), {
      fetchImpl: async () => { calls += 1; throw new TypeError('Failed to fetch'); },
      sleep: async () => {},
      healthAttempts: 2,
    }),
    /did not recover in time.*Failed to fetch/,
  );
  assert.equal(calls, 3);
});
